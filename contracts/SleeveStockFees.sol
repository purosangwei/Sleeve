// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

interface IStockRegistry {
    function isLocked(address holder) external view returns (bool);
    function consume(address holder, bytes32 action, uint256 leaf, bytes32[67] calldata sig, bytes32[8] calldata proof)
        external;
}

interface IQuietMeter {
    function isQuiet() external view returns (bool);
}

interface IXBook {
    function boundTo(bytes32 handle) external view returns (address); // SleeveFees keeps the X/GitHub/TikTok sign-ins
}

interface IStockPad {
    function buyAndBurn(address coin, uint256 amount) external returns (uint256);
}

/// @title SleeveStockFees: fees for coins paired with a tokenized stock, kept in that stock.
/// @notice Same split as Sleeve's ETH coins, paid in the stock instead of ETH: 1% to Sleeve (a tenth of it to
///         research) plus the creator's 0, 1 or 2%. There is no 0.3% alarm share on stock coins, because the alarm
///         bounty is paid in ETH. Creator fees go to a wallet, an account (signed in through SleeveFees), or holders
///         (bought back and burned). The launcher keeps 5% of the creator share when it goes to someone else.
///         Unclaimed balances follow the same quiet-platform rule as the ETH fees. No owner; the deployer can only
///         add launchpads until it locks the list.
contract SleeveStockFees {
    uint256 public constant PLATFORM_BPS = 100;
    uint256 public constant RESEARCH_PCT = 10;
    uint256 public constant LAUNCHER_PCT = 5;

    IStockRegistry public immutable registry;
    IQuietMeter public immutable meter;
    IXBook public immutable xbook;
    address public immutable treasury;
    address public immutable deployer;
    bytes32 public immutable researchA;
    bytes32 public immutable researchB;

    mapping(address => bool) public isLauncher;
    mapping(address => address) public launcherOf;
    bool public launchersLocked;

    struct Coin {
        address stock;
        uint16 creatorBps;
        bool holders; // creator share buys the coin back and burns it
        address creator; // pay to this wallet, or
        bytes32 handle; // to this account when creator is zero
        address launcher; // keeps 5% of the creator share when it goes to someone else (zero = no cut)
    }

    mapping(address => Coin) public coins;

    struct Owed {
        uint128 amount;
        uint64 era;
    }

    mapping(address => uint64) public era; // per stock token; a quiet-platform sweep starts a new one
    mapping(address => uint256) public totalOwed; // per stock token, owed in its current era
    mapping(address => uint256) public treasuryDue; // per stock token
    mapping(address => mapping(address => Owed)) private _wallets; // token => wallet
    mapping(address => mapping(bytes32 => Owed)) private _handles; // token => account
    mapping(address => uint256) public pot; // per coin, in its stock: waiting to buy back and burn

    uint256 private _lock = 1;

    event CoinRegistered(address indexed coin, address indexed stock, uint16 creatorBps, address creator, bytes32 handle);
    event Collected(address indexed coin, uint256 total, uint256 platform, uint256 research, uint256 creator, uint256 launcher);
    event Revenue(address indexed stock, uint256 amount, uint256 research);
    event Withdrawn(address indexed token, address indexed wallet, address indexed to, uint256 amount);
    event Claimed(address indexed token, bytes32 indexed handle, address indexed to, uint256 amount);
    event Swept(address indexed token, uint64 era, uint256 amount);
    event Burned(address indexed coin, uint256 stockIn, uint256 coinsBurned);
    event LauncherAdded(address launcher);
    event LaunchersLocked();

    error NotAllowed();
    error BadSetup();
    error BadFee();
    error Known();
    error Locked();
    error NotBound();
    error NotQuiet();
    error Nothing();
    error SendFailed();
    error Busy();
    error TooLittle();

    modifier guarded() {
        if (_lock != 1) revert Busy();
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(address registry_, address meter_, address xbook_, address treasury_, bytes32 researchA_, bytes32 researchB_) {
        if (
            registry_.code.length == 0 || meter_.code.length == 0 || xbook_.code.length == 0 || treasury_ == address(0)
                || researchA_ == 0 || researchB_ == 0 || researchA_ == researchB_
        ) revert BadSetup();
        registry = IStockRegistry(registry_);
        meter = IQuietMeter(meter_);
        xbook = IXBook(xbook_);
        treasury = treasury_;
        researchA = researchA_;
        researchB = researchB_;
        deployer = msg.sender;
    }

    function addLauncher(address launcher_) external {
        if (msg.sender != deployer || launchersLocked || launcher_ == address(0)) revert NotAllowed();
        isLauncher[launcher_] = true;
        emit LauncherAdded(launcher_);
    }

    function lockLaunchers() external {
        if (msg.sender != deployer) revert NotAllowed();
        launchersLocked = true;
        emit LaunchersLocked();
    }

    // ---------------- fees in ----------------

    /// @param creator a wallet, or this contract's own address for "holders", or zero with an account handle
    function registerCoin(address coin, address stock, uint16 creatorBps, address creator, bytes32 handle, address launcher_)
        external
    {
        if (!isLauncher[msg.sender]) revert NotAllowed();
        if (coins[coin].stock != address(0)) revert Known();
        if (creatorBps != 0 && creatorBps != 100 && creatorBps != 200) revert BadFee();
        if (creatorBps != 0 && (creator == address(0)) == (handle == 0)) revert BadSetup(); // exactly one payee
        bool holders = creator == address(this);
        coins[coin] = Coin(stock, creatorBps, holders, creator, handle, creator == launcher_ ? address(0) : launcher_);
        launcherOf[coin] = msg.sender;
        emit CoinRegistered(coin, stock, creatorBps, creator, handle);
    }

    /// @notice Total fee rate for a coin, in basis points (100 to 300).
    function feeBps(address coin) external view returns (uint256) {
        return PLATFORM_BPS + coins[coin].creatorBps;
    }

    /// @notice The launchpad has sent `amount` of the coin's stock here; split it.
    function collect(address coin, uint256 amount) external {
        if (msg.sender != launcherOf[coin]) revert NotAllowed();
        if (amount == 0) return;
        Coin memory c = coins[coin];
        address t = c.stock;
        uint256 toCreator = amount * c.creatorBps / (PLATFORM_BPS + c.creatorBps);
        uint256 platform = amount - toCreator;
        uint256 research = platform * RESEARCH_PCT / 100;
        uint256 a = research / 2;
        _credit(_handles[t][researchA], t, a);
        _credit(_handles[t][researchB], t, research - a);
        uint256 toLauncher = c.launcher == address(0) ? 0 : toCreator * LAUNCHER_PCT / 100;
        if (toLauncher != 0) _credit(_wallets[t][c.launcher], t, toLauncher);
        toCreator -= toLauncher;
        uint256 owed = research + toLauncher;
        if (toCreator != 0) {
            if (c.holders) pot[coin] += toCreator;
            else if (c.creator != address(0)) { _credit(_wallets[t][c.creator], t, toCreator); owed += toCreator; }
            else { _credit(_handles[t][c.handle], t, toCreator); owed += toCreator; }
        }
        totalOwed[t] += owed;
        treasuryDue[t] += platform - research;
        emit Collected(coin, amount, platform, research, toCreator, toLauncher);
    }

    /// @notice Other Sleeve revenue in a stock (the early-block extra). A tenth to research, the rest to the vault.
    function revenue(address stock, uint256 amount) external {
        if (!isLauncher[msg.sender]) revert NotAllowed();
        if (amount == 0) return;
        uint256 research = amount * RESEARCH_PCT / 100;
        uint256 a = research / 2;
        _credit(_handles[stock][researchA], stock, a);
        _credit(_handles[stock][researchB], stock, research - a);
        totalOwed[stock] += research;
        treasuryDue[stock] += amount - research;
        emit Revenue(stock, amount, research);
    }

    function _credit(Owed storage o, address token, uint256 amount) private {
        if (o.era != era[token]) {
            o.era = era[token];
            o.amount = 0;
        }
        o.amount += uint128(amount);
    }

    /// @notice Send Sleeve's share of a stock to the vault. Anyone can call it.
    function flush(address token) external guarded {
        uint256 amt = treasuryDue[token];
        if (amt == 0) revert Nothing();
        treasuryDue[token] = 0;
        _send(token, treasury, amt);
    }

    // ---------------- holders ----------------

    /// @notice Spend a "holders" coin's pot buying the coin back and burning it. Anyone can call it.
    function burn(address coin, uint256 minOut) external guarded returns (uint256 out) {
        uint256 amt = pot[coin];
        if (amt == 0) revert Nothing();
        pot[coin] = 0;
        address pad = launcherOf[coin];
        _send(coins[coin].stock, pad, amt);
        out = IStockPad(pad).buyAndBurn(coin, amt);
        if (out < minOut) revert TooLittle();
        emit Burned(coin, amt, out);
    }

    // ---------------- reading balances ----------------

    function owedToWallet(address token, address wallet) public view returns (uint256) {
        Owed memory o = _wallets[token][wallet];
        return o.era == era[token] ? o.amount : 0;
    }

    function owedToHandle(address token, bytes32 handle) public view returns (uint256) {
        Owed memory o = _handles[token][handle];
        return o.era == era[token] ? o.amount : 0;
    }

    function withdrawAction(address token, address to) public view returns (bytes32) {
        return keccak256(abi.encode("stock-withdraw", token, to, era[token]));
    }

    function claimAction(bytes32 handle, address token, address to) public view returns (bytes32) {
        return keccak256(abi.encode("stock-claim", handle, token, to, era[token]));
    }

    // ---------------- paying out ----------------

    /// @notice Withdraw what a wallet is owed in one stock. A locked wallet must use qWithdraw.
    function withdraw(address token, address to) external guarded {
        if (registry.isLocked(msg.sender)) revert Locked();
        _payWallet(token, msg.sender, to);
    }

    function qWithdraw(
        address token,
        address wallet,
        address to,
        uint256 leaf,
        bytes32[67] calldata sig,
        bytes32[8] calldata proof
    ) external guarded {
        registry.consume(wallet, withdrawAction(token, to), leaf, sig, proof);
        _payWallet(token, wallet, to);
    }

    function _payWallet(address token, address wallet, address to) private {
        uint256 amt = owedToWallet(token, wallet);
        if (amt == 0) revert Nothing();
        _wallets[token][wallet].amount = 0;
        totalOwed[token] -= amt;
        _send(token, to, amt);
        emit Withdrawn(token, wallet, to, amt);
    }

    /// @notice Claim an account's fees in one stock. Needs the linked wallet's hash-based key, like the ETH fees.
    function claim(
        bytes32 handle,
        address token,
        address to,
        uint256 leaf,
        bytes32[67] calldata sig,
        bytes32[8] calldata proof
    ) external guarded {
        address wallet = xbook.boundTo(handle);
        if (wallet == address(0)) revert NotBound();
        registry.consume(wallet, claimAction(handle, token, to), leaf, sig, proof);
        uint256 amt = owedToHandle(token, handle);
        if (amt == 0) revert Nothing();
        _handles[token][handle].amount = 0;
        totalOwed[token] -= amt;
        _send(token, to, amt);
        emit Claimed(token, handle, to, amt);
    }

    /// @notice Once the platform has gone quiet, everything unclaimed in a stock moves to the Sleeve vault.
    function sweep(address token) external guarded {
        if (!meter.isQuiet()) revert NotQuiet();
        uint256 amt = totalOwed[token];
        if (amt == 0) revert Nothing();
        totalOwed[token] = 0;
        era[token] += 1;
        _send(token, treasury, amt);
        emit Swept(token, era[token], amt);
    }

    function _send(address token, address to, uint256 amt) private {
        (bool ok, bytes memory r) = token.call(abi.encodeWithSelector(0xa9059cbb, to, amt));
        if (!ok || (r.length != 0 && !abi.decode(r, (bool)))) revert SendFailed();
    }
}
