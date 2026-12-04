// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {IPoolManager} from "./v4/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "./v4/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "./v4/types/PoolKey.sol";
import {Currency} from "./v4/types/Currency.sol";
import {BalanceDelta} from "./v4/types/BalanceDelta.sol";
import {ModifyLiquidityParams} from "./v4/types/PoolOperation.sol";
import {TickMath} from "./v4/libraries/TickMath.sol";
import {FullMath} from "./v4/libraries/FullMath.sol";
import {StateLibrary} from "./v4/libraries/StateLibrary.sol";

interface IERC20Min {
    function transfer(address to, uint256 value) external returns (bool);
    function balanceOf(address who) external view returns (uint256);
}

/// @title SleeveLadder: a creator's sell range that never buys back.
/// @notice At launch, part of the supply is placed in the coin's pool as a row of small steps above the starting price
///         (for example 20 steps between a $30k and a $500k market cap). As buyers push the price up through a step,
///         that step turns into ETH. The moment the price is past a step, the step is taken out of the pool and its
///         ETH is set aside for the creator, so it can never be used to buy coins back if the price falls.
///         Only the step the price is inside right now can trade both ways. The ETH is claimed with withdraw();
///         nothing is sent during a trade, so a payee can never block trading.
///         No owner. The launchpad is set once, by the deployer, at deploy time.
contract SleeveLadder is IUnlockCallback {
    using StateLibrary for IPoolManager;

    struct Step {
        int24 lo;
        int24 hi;
    }

    uint256 public constant MAX_STEPS = 40;
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;

    IPoolManager public immutable poolManager;
    address public immutable deployer;
    address public launchpad;

    mapping(address => Step[]) internal _steps; // per coin, lowest market cap first
    mapping(address => uint128) public liquidityOf; // the same liquidity sits in every step
    mapping(address => uint256) public next; // the next step not yet sold out
    mapping(address => address) public payee;
    mapping(address => uint256) public owed; // ETH set aside per payee, claimed with withdraw()

    event Placed(address indexed coin, address indexed payee, int24 lower, int24 upper, uint256 steps, uint256 tokens);
    event StepSold(address indexed coin, uint256 step, uint256 eth);
    event Paid(address indexed payee, uint256 eth);

    error NotAllowed();
    error BadSetup();

    constructor(address poolManager_) {
        poolManager = IPoolManager(poolManager_);
        deployer = msg.sender;
    }

    function setLaunchpad(address launchpad_) external {
        if (msg.sender != deployer || launchpad != address(0) || launchpad_ == address(0)) revert NotAllowed();
        launchpad = launchpad_;
    }

    /// @notice The launchpad sends the coins here and then calls this, once per coin, at launch.
    function place(PoolKey calldata key, int24 lower, int24 upper, uint256 n, address to) external {
        if (msg.sender != launchpad) revert NotAllowed();
        address coin = Currency.unwrap(key.currency1);
        if (_steps[coin].length != 0 || to == address(0) || n == 0 || n > MAX_STEPS || lower >= upper) revert BadSetup();
        int24 w = ((upper - lower) / int24(int256(n))) / key.tickSpacing * key.tickSpacing;
        if (w == 0) revert BadSetup();
        int24 hi = upper;
        for (uint256 i; i < n; i++) {
            int24 lo = i == n - 1 ? lower : hi - w;
            _steps[coin].push(Step(lo, hi));
            hi = lo;
        }
        uint256 tokens = IERC20Min(coin).balanceOf(address(this));
        uint256 liq = FullMath.mulDiv(
            tokens, 1 << 96, TickMath.getSqrtPriceAtTick(upper) - TickMath.getSqrtPriceAtTick(lower)
        );
        liq = liq - liq / 1e9 - n; // a hair under, so rounding in each step never needs more coins than were sent
        liquidityOf[coin] = uint128(liq);
        payee[coin] = to;
        poolManager.unlock(abi.encode(uint8(0), abi.encode(key)));
        uint256 dust = IERC20Min(coin).balanceOf(address(this));
        if (dust != 0) IERC20Min(coin).transfer(DEAD, dust);
        emit Placed(coin, to, lower, upper, n, tokens - dust);
    }

    /// @notice Called by the launchpad after every trade on a coin with a ladder: takes out any step the price is now
    ///         past and sets its ETH aside for the payee. Cheap when nothing has been crossed.
    function poke(PoolKey calldata key) external {
        if (msg.sender != launchpad) revert NotAllowed();
        address coin = Currency.unwrap(key.currency1);
        Step[] storage s = _steps[coin];
        uint256 i = next[coin];
        if (i >= s.length) return;
        (, int24 tick,,) = poolManager.getSlot0(key.toId());
        if (tick >= s[i].lo) return;
        int256 liq = -int256(uint256(liquidityOf[coin]));
        address to = payee[coin];
        uint256 got;
        while (i < s.length && tick < s[i].lo) {
            (BalanceDelta d,) = poolManager.modifyLiquidity(key, ModifyLiquidityParams(s[i].lo, s[i].hi, liq, bytes32(i)), "");
            uint256 eth = uint256(uint128(d.amount0()));
            if (d.amount1() > 0) poolManager.take(key.currency1, to, uint256(uint128(d.amount1()))); // never expected
            got += eth;
            emit StepSold(coin, i, eth);
            i++;
        }
        next[coin] = i;
        if (got != 0) {
            poolManager.mint(address(this), 0, got); // held as a claim on the pool's ETH until withdrawn
            owed[to] += got;
        }
    }

    /// @notice Pay out a payee's ETH. Anyone can call it; the ETH only ever goes to the payee.
    function withdraw(address who) external {
        uint256 amt = owed[who];
        if (amt == 0) return;
        owed[who] = 0;
        poolManager.unlock(abi.encode(uint8(1), abi.encode(who, amt)));
        emit Paid(who, amt);
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert NotAllowed();
        (uint8 op, bytes memory args) = abi.decode(data, (uint8, bytes));
        if (op == 1) {
            (address who, uint256 amt) = abi.decode(args, (address, uint256));
            poolManager.burn(address(this), 0, amt);
            poolManager.take(Currency.wrap(address(0)), who, amt);
            return "";
        }
        PoolKey memory key = abi.decode(args, (PoolKey));
        address coin = Currency.unwrap(key.currency1);
        Step[] storage s = _steps[coin];
        int256 liq = int256(uint256(liquidityOf[coin]));
        uint256 owe;
        for (uint256 i; i < s.length; i++) {
            (BalanceDelta d,) = poolManager.modifyLiquidity(key, ModifyLiquidityParams(s[i].lo, s[i].hi, liq, bytes32(i)), "");
            if (d.amount0() != 0) revert BadSetup(); // every step must start above the price, holding coins only
            owe += uint256(uint128(-d.amount1()));
        }
        poolManager.sync(key.currency1);
        IERC20Min(coin).transfer(address(poolManager), owe);
        poolManager.settle();
        return "";
    }

    /// @notice The steps of a coin's ladder (lowest market cap first), and how many are sold out.
    function steps(address coin) external view returns (Step[] memory list, uint256 soldOut, address to) {
        return (_steps[coin], next[coin], payee[coin]);
    }

    receive() external payable {
        if (msg.sender != address(poolManager)) revert NotAllowed();
    }
}
