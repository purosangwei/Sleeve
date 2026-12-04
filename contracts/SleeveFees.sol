// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

interface IRegistry {
    function isLocked(address holder) external view returns (bool);
    function consume(address holder, bytes32 action, uint256 leaf, bytes32[67] calldata sig, bytes32[8] calldata proof)
        external;
}

interface IAlarm {
    function tripped() external view returns (bool);
}

interface IBuyback {
    function fund(address coin) external payable;
}

interface IMeter {
    function record(uint256 fee) external;
    function isQuiet() external view returns (bool);
}

/// @title SleeveFees: splits every trading fee and holds what people are owed.
/// @notice Per trade: 1% Sleeve, 0.3% alarm bounty, 0%, 1% or 2% to the coin's creator (3.3% max).
///         A tenth of Sleeve's 1% goes to quantum research: half to the Ethereum Foundation, half to
///         Project Eleven, both claimed through their X accounts.
///         Creator fees go to a wallet, or to any X account, claimed after signing in with X.
///         Claims and withdrawals from locked wallets need the hash-based key (KeyRegistry).
///         There is no owner. Anything unclaimed goes to the Sleeve vault only once the platform
///         has been quiet (under 0.05 ETH a day in fees for 14 days straight).
contract SleeveFees {
    uint256 public constant PLATFORM_BPS = 100;
    uint256 public constant ALARM_BPS = 30;
    uint256 public constant RESEARCH_PCT = 10; // of the platform share, split evenly (5% each)

    IRegistry public immutable registry;
    IMeter public immutable meter;
    address public immutable alarm; // receives the bounty share
    address public immutable treasury; // the Sleeve QuantumVault
    address public immutable attester; // Sleeve's X sign-in service; signs batches with its hash key
    address public immutable deployer;
    bytes32 public immutable researchA; // keccak of the lowercase X handle, e.g. "ethereumfdn"
    bytes32 public immutable researchB;

    // Launchpads that may register coins and send fees. The deployer can add more (a future stock-pair launchpad,
    // say) until it locks the list for good. Adding one can't move or redirect any fee already owed.
    mapping(address => bool) public isLauncher;
    mapping(address => address) public launcherOf; // which launchpad made each coin
    bool public launchersLocked;
    // Coins whose creator chose "holders": their creator share goes here and buys the coin back to burn it.
    address public immutable buyback;

    struct Coin {
        bool live;
        uint16 creatorBps;
        address creator; // pay to this wallet, or
        bytes32 handle; // to this X account when creator is zero
        address launcher; // whoever launched it; keeps 5% of the creator share when it goes to someone else
    }

    mapping(address => Coin) public coins;

    // Balances carry an era. A quiet-platform sweep starts a new era, which zeroes every old balance at once.
    struct Owed {
        uint128 amount;
        uint64 era;
    }

    uint64 public era;
    uint256 public totalOwed; // owed in the current era to wallets and X accounts
    uint256 public treasuryDue;
    uint256 public alarmDue;
    mapping(address => Owed) private _wallets;
    mapping(bytes32 => Owed) private _handles;

    // X sign-in: the attester signs a Merkle root of (handle, wallet) pairs, one hash key per batch.
    bytes32[] public batches;
    mapping(bytes32 => address) public boundTo;
    mapping(bytes32 => uint256) public boundBatch; // batch index + 1; 0 means never bound

    uint256 private _lock = 1;

    event CoinRegistered(address indexed coin, uint16 creatorBps, address creator, bytes32 handle);
    event Collected(address indexed coin, uint256 total, uint256 platform, uint256 research, uint256 alarm, uint256 creator);
    event Batch(uint256 indexed index, bytes32 root);
    event Bound(bytes32 indexed handle, address indexed wallet, uint256 batch);
    event Withdrawn(address indexed wallet, address indexed to, uint256 amount);
    event Claimed(bytes32 indexed handle, address indexed to, uint256 amount);
    event Swept(uint64 era, uint256 amount);
    event Revenue(uint256 amount, uint256 research);
    event LauncherAdded(address launcher);
    event LaunchersLocked();

    error NotAllowed();
    error BadSetup();
    error BadFee();
    error Known();
    error Locked();
    error NotBound();
    error BadProof();
    error Stale();
    error NotQuiet();
    error Nothing();
    error SendFailed();
    error Busy();

    modifier guarded() {
        if (_lock != 1) revert Busy();
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(
        address registry_,
        address meter_,
        address alarm_,
        address treasury_,
        address attester_,
        bytes32 researchA_,
        bytes32 researchB_,
        address buyback_
    ) {
        if (
            registry_.code.length == 0 || meter_.code.length == 0 || alarm_.code.length == 0
                || treasury_ == address(0) || attester_ == address(0) || researchA_ == 0 || researchB_ == 0
                || researchA_ == researchB_
        ) revert BadSetup();
        registry = IRegistry(registry_);
        meter = IMeter(meter_);
        alarm = alarm_;
        treasury = treasury_;
        attester = attester_;
        researchA = researchA_;
        researchB = researchB_;
        buyback = buyback_;
        deployer = msg.sender;
    }

    function addLauncher(address launcher_) external {
        if (msg.sender != deployer || launchersLocked || launcher_ == address(0)) revert NotAllowed();
        isLauncher[launcher_] = true;
        emit LauncherAdded(launcher_);
    }

    /// @notice Close the launchpad list for good. After this nobody can add one.
    function lockLaunchers() external {
        if (msg.sender != deployer) revert NotAllowed();
        launchersLocked = true;
        emit LaunchersLocked();
    }

    // ---------------- fees in ----------------

    uint256 public constant LAUNCHER_PCT = 5;

    function registerCoin(address coin, uint16 creatorBps, address creator, bytes32 handle, address launcher_) external {
        if (!isLauncher[msg.sender]) revert NotAllowed();
        if (coins[coin].live) revert Known();
        if (creatorBps != 0 && creatorBps != 100 && creatorBps != 200) revert BadFee();
        if (creatorBps != 0 && (creator == address(0)) == (handle == 0)) revert BadSetup(); // exactly one payee
        // no launcher cut when the fees already go to the launcher's own wallet
        coins[coin] = Coin(true, creatorBps, creator, handle, creator == launcher_ ? address(0) : launcher_);
        launcherOf[coin] = msg.sender;
        emit CoinRegistered(coin, creatorBps, creator, handle);
    }

    /// @notice Total fee rate for a coin, in basis points (130 to 330).
    function feeBps(address coin) external view returns (uint256) {
        return PLATFORM_BPS + ALARM_BPS + coins[coin].creatorBps;
    }

    /// @notice The launcher sends the whole fee for one trade here, in ETH.
    function collect(address coin) external payable {
        if (msg.sender != launcherOf[coin]) revert NotAllowed();
        Coin memory c = coins[coin];
        if (!c.live) revert NotAllowed();
        uint256 v = msg.value;
        if (v == 0) return;
        uint256 total = PLATFORM_BPS + ALARM_BPS + c.creatorBps;
        uint256 toAlarm = v * ALARM_BPS / total;
        uint256 toCreator = v * c.creatorBps / total;
        uint256 platform = v - toAlarm - toCreator;
        uint256 research = platform * RESEARCH_PCT / 100;
        uint256 a = research / 2;

        _credit(_handles[researchA], a);
        _credit(_handles[researchB], research - a);
        uint256 toLauncher = c.launcher == address(0) ? 0 : toCreator * LAUNCHER_PCT / 100;
        if (toLauncher != 0) _credit(_wallets[c.launcher], toLauncher);
        toCreator -= toLauncher;
        bool toHolders = c.creator != address(0) && c.creator == buyback;
        if (toCreator != 0 && !toHolders) {
            if (c.creator != address(0)) _credit(_wallets[c.creator], toCreator);
            else _credit(_handles[c.handle], toCreator);
        }
        totalOwed += research + toLauncher + (toHolders ? 0 : toCreator);
        treasuryDue += platform - research;
        alarmDue += toAlarm;
        meter.record(platform);
        emit Collected(coin, v, platform, research, toAlarm, toCreator);
        if (toHolders && toCreator != 0) IBuyback(buyback).fund{value: toCreator}(coin); // last: buys back and burns later
    }

    /// @notice Other Sleeve revenue from the launcher (repeat-ticker fees). Split like the platform fee: a tenth to
    ///         research, the rest to the vault, and it counts towards the activity meter.
    function revenue() external payable {
        if (!isLauncher[msg.sender]) revert NotAllowed();
        uint256 v = msg.value;
        if (v == 0) return;
        uint256 research = v * RESEARCH_PCT / 100;
        uint256 a = research / 2;
        _credit(_handles[researchA], a);
        _credit(_handles[researchB], research - a);
        totalOwed += research;
        treasuryDue += v - research;
        meter.record(v);
        emit Revenue(v, research);
    }

    function _credit(Owed storage o, uint256 amount) private {
        if (o.era != era) {
            o.era = era;
            o.amount = 0;
        }
        o.amount += uint128(amount);
    }

    /// @notice Push the platform and bounty shares to the vault and the alarm. Anyone can call it.
    function flush() external guarded {
        uint256 t = treasuryDue;
        uint256 b = alarmDue;
        treasuryDue = 0;
        alarmDue = 0;
        // After Q-day the bounty has been paid out and the alarm can never release funds again,
        // so its share goes to the vault instead of being stuck there.
        if (b != 0 && IAlarm(alarm).tripped()) {
            t += b;
            b = 0;
        }
        if (t != 0) _send(treasury, t);
        if (b != 0) _send(alarm, b);
    }

    // ---------------- views ----------------

    function owedToWallet(address wallet) public view returns (uint256) {
        Owed memory o = _wallets[wallet];
        return o.era == era ? o.amount : 0;
    }

    function owedToHandle(bytes32 handle) public view returns (uint256) {
        Owed memory o = _handles[handle];
        return o.era == era ? o.amount : 0;
    }

    function batchCount() external view returns (uint256) {
        return batches.length;
    }

    function handleOf(string calldata lowercaseHandle) external pure returns (bytes32) {
        return keccak256(bytes(lowercaseHandle));
    }

    function batchAction(bytes32 root, uint256 index) public pure returns (bytes32) {
        return keccak256(abi.encode("bindings", root, index));
    }

    function withdrawAction(address to) public view returns (bytes32) {
        return keccak256(abi.encode("withdraw", to, era));
    }

    function claimAction(bytes32 handle, address to) public view returns (bytes32) {
        return keccak256(abi.encode("claim", handle, to, era));
    }

    // ---------------- wallets ----------------

    /// @notice Withdraw what a wallet is owed. A locked wallet must use qWithdraw.
    function withdraw(address to) external guarded {
        if (registry.isLocked(msg.sender)) revert Locked();
        _payWallet(msg.sender, to);
    }

    function qWithdraw(address wallet, address to, uint256 leaf, bytes32[67] calldata sig, bytes32[8] calldata proof)
        external
        guarded
    {
        registry.consume(wallet, withdrawAction(to), leaf, sig, proof);
        _payWallet(wallet, to);
    }

    function _payWallet(address wallet, address to) private {
        uint256 amt = owedToWallet(wallet);
        if (amt == 0) revert Nothing();
        _wallets[wallet].amount = 0;
        totalOwed -= amt;
        _send(to, amt);
        emit Withdrawn(wallet, to, amt);
    }

    // ---------------- X accounts ----------------

    /// @notice The attester publishes a batch of X sign-ins as one Merkle root, signed with its hash key.
    function postBatch(bytes32 root, uint256 leaf, bytes32[67] calldata sig, bytes32[8] calldata proof) external {
        uint256 index = batches.length;
        registry.consume(attester, batchAction(root, index), leaf, sig, proof);
        batches.push(root);
        emit Batch(index, root);
    }

    /// @notice Link an X account to a wallet using a published batch. A newer batch replaces an older link.
    function bind(bytes32 handle, address wallet, uint256 batch, bytes32[] calldata path) external {
        if (batch >= batches.length) revert BadProof();
        if (batch + 1 <= boundBatch[handle]) revert Stale();
        bytes32 node = keccak256(bytes.concat(keccak256(abi.encode(handle, wallet))));
        for (uint256 i; i < path.length; i++) {
            bytes32 p = path[i];
            node = node < p ? keccak256(abi.encode(node, p)) : keccak256(abi.encode(p, node));
        }
        if (node != batches[batch]) revert BadProof();
        boundTo[handle] = wallet;
        boundBatch[handle] = batch + 1;
        emit Bound(handle, wallet, batch);
    }

    /// @notice Claim an X account's fees. Always needs the linked wallet's hash-based key.
    function claim(bytes32 handle, address to, uint256 leaf, bytes32[67] calldata sig, bytes32[8] calldata proof)
        external
        guarded
    {
        address wallet = boundTo[handle];
        if (wallet == address(0)) revert NotBound();
        registry.consume(wallet, claimAction(handle, to), leaf, sig, proof);
        uint256 amt = owedToHandle(handle);
        if (amt == 0) revert Nothing();
        _handles[handle].amount = 0;
        totalOwed -= amt;
        _send(to, amt);
        emit Claimed(handle, to, amt);
    }

    // ---------------- quiet platform ----------------

    /// @notice Once the platform has gone quiet, everything unclaimed moves to the Sleeve vault.
    ///         Anyone can call it; the money can only go to the vault.
    function sweep() external guarded {
        if (!meter.isQuiet()) revert NotQuiet();
        uint256 amt = totalOwed;
        if (amt == 0) revert Nothing();
        totalOwed = 0;
        era += 1;
        _send(treasury, amt);
        emit Swept(era, amt);
    }

    function _send(address to, uint256 amt) private {
        (bool ok,) = to.call{value: amt}("");
        if (!ok) revert SendFailed();
    }
}
