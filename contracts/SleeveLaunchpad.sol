// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {IHooks} from "./v4/interfaces/IHooks.sol";
import {IPoolManager} from "./v4/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "./v4/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "./v4/types/PoolKey.sol";
import {PoolId} from "./v4/types/PoolId.sol";
import {Currency} from "./v4/types/Currency.sol";
import {BalanceDelta} from "./v4/types/BalanceDelta.sol";
import {BeforeSwapDelta, toBeforeSwapDelta} from "./v4/types/BeforeSwapDelta.sol";
import {ModifyLiquidityParams, SwapParams} from "./v4/types/PoolOperation.sol";
import {TickMath} from "./v4/libraries/TickMath.sol";
import {FullMath} from "./v4/libraries/FullMath.sol";
import {QToken} from "./QToken.sol";
import {QuantumVault} from "./QuantumVault.sol";

interface ISleeveFees {
    function registerCoin(address coin, uint16 creatorBps, address creator, bytes32 handle) external;
    function revenue() external payable;
    function feeBps(address coin) external view returns (uint256);
    function collect(address coin) external payable;
}

/// @title SleeveLaunchpad: launches Sleeve coins on Uniswap v4 and takes their fees.
/// @notice One transaction: makes the coin (with the Q-day switch), opens an ETH pool with all
///         of the supply as liquidity, and does the creator's first buy into their own
///         quantum-safe vault. The same contract is the pool's hook: every swap pays the coin's
///         fee in ETH (1.3% to 3.3%), which is passed on to SleeveFees.
///         The launch liquidity has no withdraw function: it stays in the pool for good, so the
///         market can never be pulled. No owner, no settings to change.
contract SleeveLaunchpad is IHooks, IUnlockCallback {
    uint256 public constant SUPPLY = 1_000_000_000 ether;
    uint24 public constant LP_FEE = 0; // the hook takes the fee; liquidity earns nothing
    int24 public constant TICK_SPACING = 200;
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;

    // The hook's address must carry exactly these permission bits.
    uint160 public constant HOOK_FLAGS = (1 << 13) | (1 << 7) | (1 << 6) | (1 << 3) | (1 << 2);

    IPoolManager public immutable poolManager;
    ISleeveFees public immutable fees;
    address public immutable registry;
    // Starting price, as a tick. Creators pick a starting market cap between the default (about 2 ETH) and the
    // highest allowed (about 5 ETH). A lower tick means fewer coins per ETH, so a higher starting market cap.
    int24 public immutable defaultTick;
    int24 public immutable highestCapTick;

    struct Pool {
        address coin;
        uint16 bps;
    }

    mapping(PoolId => Pool) public pools;
    mapping(address => PoolKey) internal _keys;
    mapping(address => uint256) public pending; // ETH fees per coin, held as pool claims until passed on
    address[] public coins;

    // Ticker spam limit: at most 3 live coins per ticker. A coin is live if it traded in the last 3 days (a new coin
    // counts as live from launch). Repeats pay a doubling fee to the platform: 1st free, 2nd 0.05 ETH, 3rd 0.1 ETH.
    uint256 public constant MAX_LIVE_PER_TICKER = 3;
    uint256 public constant REPEAT_FEE = 0.05 ether; // the 2nd launch; it doubles for each one after
    uint256 public constant LIVE_DAYS = 3;
    uint256 public constant LIVE_MIN_TRADE = 0.01 ether; // smaller trades don't keep a coin live (stops 1-wei keep-alives)
    uint256 public constant MAX_NAME = 32;
    uint256 public constant MAX_URI = 128;
    mapping(bytes32 => address[]) internal _byTicker; // live coins only; dead ones are pruned at the next launch
    mapping(address => uint32) public lastTradeDay;

    struct Launch {
        string name;
        string symbol;
        uint16 creatorBps; // 0, 100 or 200
        address creator; // fees to this wallet, or
        bytes32 handle; // to this X account (keccak of the lowercase handle)
        bytes32 vaultPubSeed; // the creator's hash key for their vault; root 0 = send the buy to msg.sender
        bytes32 vaultRoot;
        int24 startTick; // 0 = the default (about 2 ETH); otherwise up to the highest allowed (about 5 ETH)
        uint256 maxLaunchFee; // the most PvP fee the creator agreed to; stops a front-runner forcing one on them
        string uri; // ipfs:// link to the coin's metadata JSON (image, description, links), or empty
    }

    event Launched(address indexed coin, address indexed by, address vault, uint256 devBuy, uint256 tokensOut);
    event Metadata(address indexed coin, string uri);
    event Fee(address indexed coin, uint256 amount);
    event Distributed(address indexed coin, uint256 amount);

    error NotPoolManager();
    error NotAllowed();
    error BadSetup();
    error UnknownPool();
    error TooLittle();
    error BadStart();
    error BadTicker();
    error TickerFull();
    error FeeNotPaid();
    error FeeTooHigh();
    error BadName();
    error BadUri();

    modifier onlyPM() {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        _;
    }

    constructor(address poolManager_, address fees_, address registry_, int24 defaultTick_, int24 highestCapTick_) {
        if (uint160(address(this)) & ((1 << 14) - 1) != HOOK_FLAGS) revert BadSetup();
        if (
            defaultTick_ % TICK_SPACING != 0 || highestCapTick_ % TICK_SPACING != 0 || highestCapTick_ <= 0
                || highestCapTick_ > defaultTick_ || defaultTick_ >= TickMath.maxUsableTick(TICK_SPACING)
        ) revert BadSetup();
        poolManager = IPoolManager(poolManager_);
        fees = ISleeveFees(fees_);
        registry = registry_;
        defaultTick = defaultTick_;
        highestCapTick = highestCapTick_;
    }

    receive() external payable {
        if (msg.sender != address(poolManager)) revert NotAllowed();
    }

    // ---------------- launching ----------------

    /// @notice Launch a coin. msg.value is the creator's first buy (optional).
    function launch(Launch calldata p) external payable returns (address coin, address vault) {
        // Ticker rules first: clean ticker, room under the cap, and the repeat fee (the rest of msg.value is the first buy).
        bytes32 tk = tickerKey(p.symbol);
        uint256 live = _pruneTicker(tk);
        if (live >= MAX_LIVE_PER_TICKER) revert TickerFull();
        uint256 repeatFee = _repeatFee(live);
        if (repeatFee > p.maxLaunchFee) revert FeeTooHigh(); // someone launched this ticker first; nothing is charged
        if (msg.value < repeatFee) revert FeeNotPaid();
        if (bytes(p.name).length == 0 || bytes(p.name).length > MAX_NAME) revert BadName();
        if (!_okUri(p.uri)) revert BadUri();
        uint256 devBuy = msg.value - repeatFee;

        coin = address(new QToken(p.name, p.symbol, p.uri, SUPPLY, address(this), registry));
        _byTicker[tk].push(coin);
        lastTradeDay[coin] = uint32(block.timestamp / 1 days);
        fees.registerCoin(coin, p.creatorBps, p.creator, p.handle);

        PoolKey memory key = PoolKey({
            currency0: Currency.wrap(address(0)),
            currency1: Currency.wrap(coin),
            fee: LP_FEE,
            tickSpacing: TICK_SPACING,
            hooks: IHooks(address(this))
        });
        pools[key.toId()] = Pool(coin, uint16(fees.feeBps(coin)));
        _keys[coin] = key;
        coins.push(coin);
        if (repeatFee != 0) fees.revenue{value: repeatFee}(); // after this contract's own bookkeeping

        address to = msg.sender;
        if (p.vaultRoot != bytes32(0)) {
            vault = address(new QuantumVault(p.vaultPubSeed, p.vaultRoot));
            to = vault;
        }

        int24 start = p.startTick == 0 ? defaultTick : p.startTick;
        if (start % TICK_SPACING != 0 || start < highestCapTick || start > defaultTick) revert BadStart();
        poolManager.initialize(key, TickMath.getSqrtPriceAtTick(start));
        bytes memory out = poolManager.unlock(abi.encode(uint8(0), abi.encode(key, devBuy, to, start)));
        uint256 tokensOut = abi.decode(out, (uint256));

        uint256 dust = QToken(coin).balanceOf(address(this));
        if (dust != 0) QToken(coin).transfer(DEAD, dust);
        emit Launched(coin, msg.sender, vault, devBuy, tokensOut);
        if (bytes(p.uri).length != 0) emit Metadata(coin, p.uri);
    }

    /// @dev Metadata links are empty or ipfs:// (content-addressed, so they can't be swapped later), at most MAX_URI bytes,
    ///      with no spaces, quotes or control characters.
    function _okUri(string calldata uri) internal pure returns (bool) {
        bytes calldata b = bytes(uri);
        if (b.length == 0) return true;
        if (b.length > MAX_URI || b.length < 8) return false;
        if (b[0] != 'i' || b[1] != 'p' || b[2] != 'f' || b[3] != 's' || b[4] != ':' || b[5] != '/' || b[6] != '/') return false;
        for (uint256 i = 7; i < b.length; i++) {
            bytes1 c = b[i];
            if (c <= 0x20 || c >= 0x7f || c == '"' || c == "'" || c == '<' || c == '>' || c == 0x5c) return false;
        }
        return true;
    }

    /// @notice Tickers are 1 to 10 characters: letters A-Z (either case) and 0-9 only, so look-alikes can't dodge the
    ///         limit. Case doesn't matter for the limit: $pepe, $Pepe and $PEPE share one quota.
    function tickerKey(string calldata symbol) public pure returns (bytes32) {
        bytes calldata b = bytes(symbol);
        if (b.length == 0 || b.length > 10) revert BadTicker();
        bytes memory up = new bytes(b.length);
        for (uint256 i; i < b.length; i++) {
            bytes1 ch = b[i];
            if (ch >= 0x61 && ch <= 0x7A) ch = bytes1(uint8(ch) - 32); // a-z counts as A-Z
            else if (!((ch >= 0x41 && ch <= 0x5A) || (ch >= 0x30 && ch <= 0x39))) revert BadTicker();
            up[i] = ch;
        }
        return keccak256(up);
    }

    function _isLive(address coin) internal view returns (bool) {
        return block.timestamp / 1 days <= uint256(lastTradeDay[coin]) + LIVE_DAYS;
    }

    function _pruneTicker(bytes32 tk) internal returns (uint256) {
        address[] storage list = _byTicker[tk];
        uint256 i;
        while (i < list.length) {
            if (_isLive(list[i])) i++;
            else { list[i] = list[list.length - 1]; list.pop(); }
        }
        return list.length;
    }

    /// @notice For the launch page: how many live coins share this ticker, and the fee to launch another (or full).
    function tickerStatus(string calldata symbol) external view returns (uint256 live, uint256 fee, bool full) {
        address[] storage list = _byTicker[tickerKey(symbol)];
        for (uint256 i; i < list.length; i++) if (_isLive(list[i])) live++;
        full = live >= MAX_LIVE_PER_TICKER;
        fee = full ? 0 : _repeatFee(live);
    }

    function _repeatFee(uint256 live) internal pure returns (uint256) {
        return live == 0 ? 0 : REPEAT_FEE << (live - 1);
    }

    /// @notice Pass a coin's collected fees on to SleeveFees. Anyone can call it.
    function distribute(address coin) external {
        uint256 amt = pending[coin];
        if (amt == 0) return;
        pending[coin] = 0;
        poolManager.unlock(abi.encode(uint8(1), abi.encode(amt)));
        fees.collect{value: amt}(coin);
        emit Distributed(coin, amt);
    }

    /// @notice Called by a Sleeve coin after it has moved a locked holder's tokens here (QToken.qSell).
    ///         Sells them into the pool, takes the coin's usual fee, and pays the ETH out.
    function sellFor(address, uint256 amount, uint256 minEthOut, address to) external returns (uint256 ethOut) {
        PoolKey memory key = _keys[msg.sender];
        if (address(key.hooks) != address(this)) revert NotAllowed(); // only our own coins
        ethOut = abi.decode(poolManager.unlock(abi.encode(uint8(2), abi.encode(key, amount, to))), (uint256));
        if (ethOut < minEthOut) revert TooLittle();
    }

    function poolKey(address coin) external view returns (PoolKey memory) {
        return _keys[coin];
    }

    function coinCount() external view returns (uint256) {
        return coins.length;
    }

    function unlockCallback(bytes calldata data) external onlyPM returns (bytes memory) {
        (uint8 op, bytes memory args) = abi.decode(data, (uint8, bytes));
        if (op == 1) {
            uint256 amt = abi.decode(args, (uint256));
            poolManager.burn(address(this), 0, amt);
            poolManager.take(Currency.wrap(address(0)), address(this), amt);
            return "";
        }
        if (op == 2) { // sell for a locked holder; v4 skips the hook when the hook swaps, so the fee is taken here
            (PoolKey memory k, uint256 amount, address to) = abi.decode(args, (PoolKey, uint256, address));
            BalanceDelta d = poolManager.swap(k, SwapParams(false, -int256(amount), TickMath.MAX_SQRT_PRICE - 1), "");
            poolManager.sync(k.currency1);
            uint256 used = uint256(uint128(-d.amount1()));
            QToken(Currency.unwrap(k.currency1)).transfer(address(poolManager), used);
            poolManager.settle();
            if (used < amount) QToken(Currency.unwrap(k.currency1)).transfer(to, amount - used); // pool ran dry: hand back the rest
            uint256 out = uint256(uint128(d.amount0()));
            Pool memory pool = pools[k.toId()];
            uint256 fee = out * pool.bps / 10_000;
            if (fee != 0) {
                poolManager.mint(address(this), 0, fee);
                pending[pool.coin] += fee;
                emit Fee(pool.coin, fee);
            }
            poolManager.take(Currency.wrap(address(0)), to, out - fee);
            return abi.encode(out - fee);
        }
        (PoolKey memory key, uint256 devBuy, address to, int24 startTick) = abi.decode(args, (PoolKey, uint256, address, int24));

        // All of the supply as one position, from the starting price all the way down.
        int24 lower = TickMath.minUsableTick(TICK_SPACING);
        uint160 sqrtLower = TickMath.getSqrtPriceAtTick(lower);
        uint160 sqrtUpper = TickMath.getSqrtPriceAtTick(startTick);
        uint256 liquidity = FullMath.mulDiv(SUPPLY, 1 << 96, sqrtUpper - sqrtLower);
        (BalanceDelta added,) = poolManager.modifyLiquidity(
            key, ModifyLiquidityParams(lower, startTick, int256(liquidity), bytes32(0)), ""
        );
        uint256 owed = uint256(uint128(-added.amount1()));
        poolManager.sync(key.currency1);
        QToken(Currency.unwrap(key.currency1)).transfer(address(poolManager), owed);
        poolManager.settle();

        uint256 tokensOut;
        if (devBuy != 0) {
            // v4 skips the hook when the hook itself swaps, so the first buy's fee is charged here.
            Pool memory pool = pools[key.toId()];
            uint256 fee = devBuy * pool.bps / 10_000;
            if (fee != 0) {
                poolManager.mint(address(this), 0, fee);
                pending[pool.coin] += fee;
                emit Fee(pool.coin, fee);
            }
            BalanceDelta d = poolManager.swap(
                key, SwapParams(true, -int256(devBuy - fee), TickMath.MIN_SQRT_PRICE + 1), ""
            );
            poolManager.settle{value: uint256(uint128(-d.amount0())) + fee}();
            tokensOut = uint256(uint128(d.amount1()));
            poolManager.take(key.currency1, to, tokensOut);
        }
        return abi.encode(tokensOut);
    }

    // ---------------- hook ----------------

    /// @dev Only this contract may open pools that use it.
    function beforeInitialize(address sender, PoolKey calldata, uint160) external view onlyPM returns (bytes4) {
        if (sender != address(this)) revert NotAllowed();
        return IHooks.beforeInitialize.selector;
    }

    /// @dev When ETH is the amount the trader fixed (buying with an exact ETH amount, or selling for an
    ///      exact ETH amount), the fee comes off that amount before the swap.
    function beforeSwap(address, PoolKey calldata key, SwapParams calldata params, bytes calldata)
        external
        onlyPM
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        bool ethSpecified = params.zeroForOne == (params.amountSpecified < 0);
        if (!ethSpecified) return (IHooks.beforeSwap.selector, toBeforeSwapDelta(0, 0), 0);
        uint256 amt = params.amountSpecified < 0 ? uint256(-params.amountSpecified) : uint256(params.amountSpecified);
        uint256 fee = _take(key, amt);
        return (IHooks.beforeSwap.selector, toBeforeSwapDelta(int128(int256(fee)), 0), 0);
    }

    /// @dev Otherwise ETH is the other side of the trade, and the fee is added to what the trader pays
    ///      or taken from what they receive.
    function afterSwap(address, PoolKey calldata key, SwapParams calldata params, BalanceDelta delta, bytes calldata)
        external
        onlyPM
        returns (bytes4, int128)
    {
        bool ethSpecified = params.zeroForOne == (params.amountSpecified < 0);
        if (ethSpecified) return (IHooks.afterSwap.selector, 0);
        int128 eth = delta.amount0();
        uint256 amt = eth < 0 ? uint256(uint128(-eth)) : uint256(uint128(eth));
        uint256 fee = _take(key, amt);
        return (IHooks.afterSwap.selector, int128(int256(fee)));
    }

    function _take(PoolKey calldata key, uint256 amt) private returns (uint256 fee) {
        Pool memory pool = pools[key.toId()];
        if (pool.coin == address(0)) revert UnknownPool();
        uint32 today = uint32(block.timestamp / 1 days);
        // A real trade keeps the coin live for the ticker limit; dust trades don't.
        if (amt >= LIVE_MIN_TRADE && lastTradeDay[pool.coin] != today) lastTradeDay[pool.coin] = today;
        fee = amt * pool.bps / 10_000;
        if (fee == 0) return 0;
        poolManager.mint(address(this), 0, fee); // ETH claim; turned into ETH by distribute()
        pending[pool.coin] += fee;
        emit Fee(pool.coin, fee);
    }

    // ---------------- unused hook points ----------------

    function afterInitialize(address, PoolKey calldata, uint160, int24) external pure returns (bytes4) {
        revert NotAllowed();
    }

    function beforeAddLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        revert NotAllowed();
    }

    function afterAddLiquidity(
        address,
        PoolKey calldata,
        ModifyLiquidityParams calldata,
        BalanceDelta,
        BalanceDelta,
        bytes calldata
    ) external pure returns (bytes4, BalanceDelta) {
        revert NotAllowed();
    }

    function beforeRemoveLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        revert NotAllowed();
    }

    function afterRemoveLiquidity(
        address,
        PoolKey calldata,
        ModifyLiquidityParams calldata,
        BalanceDelta,
        BalanceDelta,
        bytes calldata
    ) external pure returns (bytes4, BalanceDelta) {
        revert NotAllowed();
    }

    function beforeDonate(address, PoolKey calldata, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        revert NotAllowed();
    }

    function afterDonate(address, PoolKey calldata, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        revert NotAllowed();
    }
}
