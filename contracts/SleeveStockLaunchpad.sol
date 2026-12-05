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

interface IStockFees {
    function registerCoin(address coin, address stock, uint16 creatorBps, address creator, bytes32 handle, address launcher)
        external;
    function feeBps(address coin) external view returns (uint256);
    function collect(address coin, uint256 amount) external;
    function revenue(address stock, uint256 amount) external;
}

interface IVaultFactory {
    function make(bytes32 pubSeed, bytes32 root) external returns (address);
}

interface IEthRevenue {
    function revenue() external payable; // SleeveFees: the repeat-ticker fee is paid in ETH
}

interface IERC20Min {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function decimals() external view returns (uint8);
}

/// @title SleeveStockLaunchpad: Sleeve coins paired with a tokenized stock instead of ETH.
/// @notice Works like the ETH launchpad: one transaction makes the coin (with the Q-day switch), opens a Uniswap v4
///         pool with the whole supply as liquidity that can never be withdrawn, and does the creator's optional first
///         buy. The pool is paired with a stock from a short allowlist (e.g. NVDAon), and every trade pays its fee in
///         that stock, passed on to SleeveStockFees. Every trade in the launch block and the next pays 25%, then the fee steps down to normal by block 5; the extra goes to Sleeve.
///
///         The deployer can list stocks, set each one's starting-price range, and pause new launches on a stock (if its
///         issuer ever blocks transfers), until it gives that up for good with renounce(). None of that can touch an
///         existing pool, its liquidity or its fees.
contract SleeveStockLaunchpad is IHooks, IUnlockCallback {
    uint256 public constant SUPPLY = 1_000_000_000 ether;
    int24 public constant TICK_SPACING = 200;
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint160 public constant HOOK_FLAGS = (1 << 13) | (1 << 7) | (1 << 6) | (1 << 3) | (1 << 2);

    uint256 public constant EARLY_BPS = 2500;
    uint256 public constant EARLY_FULL_BLOCKS = 2; // 25% in the launch block and the next
    uint256 public constant EARLY_END_BLOCKS = 5; // then down in equal steps, normal from block 5

    uint256 public constant MAX_LIVE_PER_TICKER = 3;
    uint256 public constant REPEAT_FEE = 0.05 ether;
    uint256 public constant LIVE_DAYS = 7;
    uint256 public constant MAX_NAME = 32;
    uint256 public constant MAX_URI = 128;

    IPoolManager public immutable poolManager;
    IStockFees public immutable fees;
    IEthRevenue public immutable ethFees;
    address public immutable registry;
    IVaultFactory public immutable vaults;
    address public deployer; // zero after renounce()

    struct Stock {
        bool listed;
        bool paused;
        int24 minTick; // starting price range, as ticks of "stock per coin": higher = higher starting market cap
        int24 maxTick;
        uint256 liveMin; // smallest trade (in the stock) that keeps a coin live for the ticker limit
    }

    struct Pool {
        address coin;
        address stock;
        uint16 bps;
        bool stockIs0;
        uint64 startBlock;
    }

    mapping(address => Stock) public stocks;
    address[] public stockList;
    mapping(PoolId => Pool) public pools;
    mapping(address => PoolKey) internal _keys;
    mapping(address => uint256) public pending; // per coin, in its stock, held as pool claims until passed on
    mapping(address => uint256) public extraPending; // per stock: early-block extra
    address[] public coins;
    mapping(bytes32 => address[]) internal _byTicker;
    mapping(address => uint32) public lastTradeDay;

    struct Launch {
        string name;
        string symbol;
        address stock;
        uint16 creatorBps; // 0, 100 or 200
        address creator; // fees to this wallet, or SleeveStockFees for "holders", or
        bytes32 handle; // to this account
        bytes32 vaultPubSeed; // the creator's hash key for their vault; root 0 = send the buy to msg.sender
        bytes32 vaultRoot;
        int24 startTick; // "stock per coin" tick, inside the stock's range
        uint256 devBuy; // stock the creator spends on the first buy (approve this contract first); 0 = none
        uint256 maxLaunchFee; // the most repeat-ticker fee (ETH) the creator agreed to
        string uri;
    }

    event Launched(address indexed coin, address indexed by, address indexed stock, address vault, uint256 devBuy, uint256 tokensOut);
    event Metadata(address indexed coin, string uri);
    event Fee(address indexed coin, uint256 amount);
    event Distributed(address indexed coin, uint256 amount);
    event StockSet(address indexed stock, bool paused, int24 minTick, int24 maxTick, uint256 liveMin);
    event Renounced();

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
    error BadStock();
    error SendFailed();

    modifier onlyPM() {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        _;
    }

    constructor(address poolManager_, address fees_, address ethFees_, address registry_, address vaults_, address admin_) {
        if (uint160(address(this)) & ((1 << 14) - 1) != HOOK_FLAGS) revert BadSetup();
        poolManager = IPoolManager(poolManager_);
        fees = IStockFees(fees_);
        ethFees = IEthRevenue(ethFees_);
        registry = registry_;
        vaults = IVaultFactory(vaults_);
        deployer = admin_; // passed in: the launchpad is made through the shared CREATE2 deployer
    }

    // ---------------- stock list ----------------

    /// @notice List a stock or change its starting-price range or pause flag. New launches only.
    function setStock(address stock, bool paused, int24 minTick, int24 maxTick, uint256 liveMin) external {
        if (msg.sender != deployer) revert NotAllowed();
        if (
            stock.code.length == 0 || IERC20Min(stock).decimals() != 18 || minTick % TICK_SPACING != 0
                || maxTick % TICK_SPACING != 0 || minTick > maxTick || minTick <= TickMath.minUsableTick(TICK_SPACING)
                || maxTick >= TickMath.maxUsableTick(TICK_SPACING)
        ) revert BadStock();
        if (!stocks[stock].listed) stockList.push(stock);
        stocks[stock] = Stock(true, paused, minTick, maxTick, liveMin);
        emit StockSet(stock, paused, minTick, maxTick, liveMin);
    }

    /// @notice Give up the stock list for good. After this nothing on this contract can be changed by anyone.
    function renounce() external {
        if (msg.sender != deployer) revert NotAllowed();
        deployer = address(0);
        emit Renounced();
    }

    function stockCount() external view returns (uint256) {
        return stockList.length;
    }

    // ---------------- launching ----------------

    function launch(Launch calldata p) external payable returns (address coin, address vault) {
        Stock memory st = stocks[p.stock];
        if (!st.listed || st.paused) revert BadStock();
        int24 tc = p.startTick;
        if (tc % TICK_SPACING != 0 || tc < st.minTick || tc > st.maxTick) revert BadStart();

        bytes32 tk = tickerKey(p.symbol);
        uint256 live = _pruneTicker(tk);
        if (live >= MAX_LIVE_PER_TICKER) revert TickerFull();
        uint256 repeatFee = live == 0 ? 0 : REPEAT_FEE << (live - 1);
        if (repeatFee > p.maxLaunchFee) revert FeeTooHigh();
        if (msg.value != repeatFee) revert FeeNotPaid();
        if (bytes(p.name).length == 0 || bytes(p.name).length > MAX_NAME) revert BadName();
        if (!_okUri(p.uri)) revert BadUri();

        coin = address(new QToken(p.name, p.symbol, p.uri, SUPPLY, address(this), registry));
        _byTicker[tk].push(coin);
        lastTradeDay[coin] = uint32(block.timestamp / 1 days);
        fees.registerCoin(coin, p.stock, p.creatorBps, p.creator, p.handle, msg.sender);

        bool stockIs0 = p.stock < coin;
        PoolKey memory key = PoolKey({
            currency0: Currency.wrap(stockIs0 ? p.stock : coin),
            currency1: Currency.wrap(stockIs0 ? coin : p.stock),
            fee: 0,
            tickSpacing: TICK_SPACING,
            hooks: IHooks(address(this))
        });
        pools[key.toId()] = Pool(coin, p.stock, uint16(fees.feeBps(coin)), stockIs0, uint64(block.number));
        _keys[coin] = key;
        coins.push(coin);
        if (repeatFee != 0) ethFees.revenue{value: repeatFee}();

        address to = msg.sender;
        if (p.vaultRoot != bytes32(0)) {
            vault = vaults.make(p.vaultPubSeed, p.vaultRoot);
            to = vault;
        }
        if (p.devBuy != 0) _pull(p.stock, msg.sender, p.devBuy);

        // Pool price is currency1 per currency0. With the coin as currency0 that's stock per coin (the tick as given);
        // with the coin as currency1 it's coin per stock (the tick flipped).
        int24 start = stockIs0 ? -tc : tc;
        poolManager.initialize(key, TickMath.getSqrtPriceAtTick(start));
        uint256 tokensOut = abi.decode(poolManager.unlock(abi.encode(uint8(0), abi.encode(key, p.devBuy, to, start))), (uint256));

        uint256 dust = QToken(coin).balanceOf(address(this));
        if (dust != 0) QToken(coin).transfer(DEAD, dust);
        emit Launched(coin, msg.sender, p.stock, vault, p.devBuy, tokensOut);
        if (bytes(p.uri).length != 0) emit Metadata(coin, p.uri);
    }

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

    function tickerKey(string calldata symbol) public pure returns (bytes32) {
        bytes calldata b = bytes(symbol);
        if (b.length == 0 || b.length > 10) revert BadTicker();
        bytes memory up = new bytes(b.length);
        for (uint256 i; i < b.length; i++) {
            bytes1 ch = b[i];
            if (ch >= 0x61 && ch <= 0x7A) ch = bytes1(uint8(ch) - 32);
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

    function tickerStatus(string calldata symbol) external view returns (uint256 live, uint256 fee, bool full) {
        address[] storage list = _byTicker[tickerKey(symbol)];
        for (uint256 i; i < list.length; i++) if (_isLive(list[i])) live++;
        full = live >= MAX_LIVE_PER_TICKER;
        fee = full || live == 0 ? 0 : REPEAT_FEE << (live - 1);
    }

    // ---------------- fees out ----------------

    /// @notice Pass a coin's collected fees (and its stock's early-block extra) on to SleeveStockFees. Anyone can call it.
    function distribute(address coin) external {
        address stock = Currency.unwrap(_keys[coin].currency0) == coin
            ? Currency.unwrap(_keys[coin].currency1)
            : Currency.unwrap(_keys[coin].currency0);
        if (stock == address(0)) revert UnknownPool();
        uint256 amt = pending[coin];
        uint256 extra = extraPending[stock];
        if (amt + extra == 0) return;
        pending[coin] = 0;
        extraPending[stock] = 0;
        poolManager.unlock(abi.encode(uint8(1), abi.encode(stock, amt + extra)));
        if (amt != 0) fees.collect(coin, amt);
        if (extra != 0) fees.revenue(stock, extra);
        emit Distributed(coin, amt);
    }

    /// @notice SleeveStockFees has sent a "holders" coin's pot here: buy the coin and burn it.
    function buyAndBurn(address coin, uint256 amount) external returns (uint256 out) {
        if (msg.sender != address(fees)) revert NotAllowed();
        out = abi.decode(poolManager.unlock(abi.encode(uint8(3), abi.encode(_keys[coin], amount))), (uint256));
    }

    /// @notice Called by a Sleeve coin after it has moved a locked holder's tokens here (QToken.qSell). Sells them and
    ///         pays out the stock (the "minEthOut" name comes from the coin's interface; here it is stock).
    function sellFor(address, uint256 amount, uint256 minOut, address to) external returns (uint256 out) {
        PoolKey memory key = _keys[msg.sender];
        if (address(key.hooks) != address(this)) revert NotAllowed();
        out = abi.decode(poolManager.unlock(abi.encode(uint8(2), abi.encode(key, amount, to))), (uint256));
        if (out < minOut) revert TooLittle();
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
            (address stock, uint256 amt) = abi.decode(args, (address, uint256));
            poolManager.burn(address(this), uint160(stock), amt);
            poolManager.take(Currency.wrap(stock), address(fees), amt);
            return "";
        }
        if (op == 2) return abi.encode(_sellForHolder(args));
        if (op == 3) {
            (PoolKey memory k, uint256 amount) = abi.decode(args, (PoolKey, uint256));
            return abi.encode(_buy(k, amount, DEAD));
        }
        (PoolKey memory key, uint256 devBuy, address to, int24 start) = abi.decode(args, (PoolKey, uint256, address, int24));
        Pool memory pool = pools[key.toId()];
        _addLiquidity(key, pool, start);
        return abi.encode(devBuy == 0 ? 0 : _buy(key, devBuy, to));
    }

    /// @dev The whole supply as one position on the coin's side of the starting price, out to the end of the range.
    function _addLiquidity(PoolKey memory key, Pool memory pool, int24 start) private {
        int24 lower;
        int24 upper;
        uint256 liquidity;
        if (pool.stockIs0) { // coin is currency1: it sits below the price
            lower = TickMath.minUsableTick(TICK_SPACING);
            upper = start;
            uint160 a = TickMath.getSqrtPriceAtTick(lower);
            uint160 b = TickMath.getSqrtPriceAtTick(upper);
            liquidity = FullMath.mulDiv(SUPPLY, 1 << 96, b - a);
        } else { // coin is currency0: it sits above the price
            lower = start;
            upper = TickMath.maxUsableTick(TICK_SPACING);
            uint160 a = TickMath.getSqrtPriceAtTick(lower);
            uint160 b = TickMath.getSqrtPriceAtTick(upper);
            liquidity = FullMath.mulDiv(FullMath.mulDiv(SUPPLY, a, 1 << 96), b, b - a);
        }
        (BalanceDelta added,) =
            poolManager.modifyLiquidity(key, ModifyLiquidityParams(lower, upper, int256(liquidity), bytes32(0)), "");
        uint256 owed = uint256(uint128(-(pool.stockIs0 ? added.amount1() : added.amount0())));
        Currency c = pool.stockIs0 ? key.currency1 : key.currency0;
        poolManager.sync(c);
        QToken(pool.coin).transfer(address(poolManager), owed);
        poolManager.settle();
    }

    /// @dev A buy by this contract (creator's first buy, or a holders burn). v4 skips the hook when the hook swaps, so
    ///      the coin's normal fee is charged here. The stock must already be in this contract.
    function _buy(PoolKey memory key, uint256 amount, address to) private returns (uint256 out) {
        Pool memory pool = pools[key.toId()];
        uint256 fee = amount * pool.bps / 10_000;
        if (fee != 0) {
            poolManager.mint(address(this), uint160(pool.stock), fee);
            pending[pool.coin] += fee;
            emit Fee(pool.coin, fee);
        }
        bool zf1 = pool.stockIs0; // stock in
        BalanceDelta d = poolManager.swap(
            key,
            SwapParams(zf1, -int256(amount - fee), zf1 ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1),
            ""
        );
        uint256 paid = uint256(uint128(-(zf1 ? d.amount0() : d.amount1())));
        poolManager.sync(Currency.wrap(pool.stock));
        _send(pool.stock, address(poolManager), paid + fee);
        poolManager.settle();
        if (paid + fee < amount) _send(pool.stock, DEAD, amount - paid - fee); // pool ran out of coins: burn the rest
        out = uint256(uint128(zf1 ? d.amount1() : d.amount0()));
        poolManager.take(Currency.wrap(pool.coin), to, out);
    }

    function _sellForHolder(bytes memory args) private returns (uint256) {
        (PoolKey memory k, uint256 amount, address to) = abi.decode(args, (PoolKey, uint256, address));
        Pool memory pool = pools[k.toId()];
        bool zf1 = !pool.stockIs0; // coin in
        BalanceDelta d = poolManager.swap(
            k, SwapParams(zf1, -int256(amount), zf1 ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1), ""
        );
        uint256 used = uint256(uint128(-(zf1 ? d.amount0() : d.amount1())));
        poolManager.sync(Currency.wrap(pool.coin));
        QToken(pool.coin).transfer(address(poolManager), used);
        poolManager.settle();
        if (used < amount) QToken(pool.coin).transfer(to, amount - used);
        uint256 out = uint256(uint128(zf1 ? d.amount1() : d.amount0()));
        uint256 fee = out * pool.bps / 10_000;
        if (fee != 0) {
            poolManager.mint(address(this), uint160(pool.stock), fee);
            pending[pool.coin] += fee;
            emit Fee(pool.coin, fee);
        }
        poolManager.take(Currency.wrap(pool.stock), to, out - fee);
        return out - fee;
    }

    function _pull(address token, address from, uint256 amt) private {
        (bool ok, bytes memory r) = token.call(abi.encodeWithSelector(0x23b872dd, from, address(this), amt));
        if (!ok || (r.length != 0 && !abi.decode(r, (bool)))) revert SendFailed();
    }

    function _send(address token, address to, uint256 amt) private {
        (bool ok, bytes memory r) = token.call(abi.encodeWithSelector(0xa9059cbb, to, amt));
        if (!ok || (r.length != 0 && !abi.decode(r, (bool)))) revert SendFailed();
    }

    // ---------------- hook ----------------

    function beforeInitialize(address sender, PoolKey calldata, uint160) external view onlyPM returns (bytes4) {
        if (sender != address(this)) revert NotAllowed();
        return IHooks.beforeInitialize.selector;
    }

    /// @dev When the stock is the amount the trader fixed, the fee comes off that amount before the swap.
    function beforeSwap(address, PoolKey calldata key, SwapParams calldata params, bytes calldata)
        external
        onlyPM
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        Pool memory pool = _pool(key);
        bool specifiedIs0 = params.zeroForOne == (params.amountSpecified < 0);
        if (specifiedIs0 != pool.stockIs0) return (IHooks.beforeSwap.selector, toBeforeSwapDelta(0, 0), 0);
        uint256 amt = params.amountSpecified < 0 ? uint256(-params.amountSpecified) : uint256(params.amountSpecified);
        uint256 fee = _take(pool, amt);
        return (IHooks.beforeSwap.selector, toBeforeSwapDelta(int128(int256(fee)), 0), 0);
    }

    /// @dev Otherwise the stock is the other side, and the fee is added to what the trader pays or taken from what
    ///      they receive.
    function afterSwap(address, PoolKey calldata key, SwapParams calldata params, BalanceDelta delta, bytes calldata)
        external
        onlyPM
        returns (bytes4, int128)
    {
        Pool memory pool = _pool(key);
        bool specifiedIs0 = params.zeroForOne == (params.amountSpecified < 0);
        if (specifiedIs0 == pool.stockIs0) return (IHooks.afterSwap.selector, 0);
        int128 s = pool.stockIs0 ? delta.amount0() : delta.amount1();
        uint256 amt = s < 0 ? uint256(uint128(-s)) : uint256(uint128(s));
        uint256 fee = _take(pool, amt);
        return (IHooks.afterSwap.selector, int128(int256(fee)));
    }

    function _pool(PoolKey calldata key) private view returns (Pool memory pool) {
        pool = pools[key.toId()];
        if (pool.coin == address(0)) revert UnknownPool();
    }

    function _take(Pool memory pool, uint256 amt) private returns (uint256 fee) {
        uint32 today = uint32(block.timestamp / 1 days);
        if (amt >= stocks[pool.stock].liveMin && lastTradeDay[pool.coin] != today) lastTradeDay[pool.coin] = today;
        fee = amt * pool.bps / 10_000;
        uint256 extra;
        uint256 e = block.number - pool.startBlock;
        if (e < EARLY_END_BLOCKS) {
            uint256 b = e < EARLY_FULL_BLOCKS ? EARLY_BPS
                : EARLY_BPS - (EARLY_BPS - pool.bps) * (e - EARLY_FULL_BLOCKS + 1) / (EARLY_END_BLOCKS - EARLY_FULL_BLOCKS + 1);
            extra = amt * b / 10_000 - fee;
            extraPending[pool.stock] += extra;
        }
        if (fee + extra == 0) return 0;
        poolManager.mint(address(this), uint160(pool.stock), fee + extra);
        pending[pool.coin] += fee;
        emit Fee(pool.coin, fee);
        fee += extra;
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

    function afterAddLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, BalanceDelta, BalanceDelta, bytes calldata)
        external
        pure
        returns (bytes4, BalanceDelta)
    {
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
