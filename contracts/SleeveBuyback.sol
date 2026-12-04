// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {IPoolManager} from "./v4/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "./v4/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "./v4/types/PoolKey.sol";
import {Currency} from "./v4/types/Currency.sol";
import {BalanceDelta} from "./v4/types/BalanceDelta.sol";
import {SwapParams} from "./v4/types/PoolOperation.sol";
import {TickMath} from "./v4/libraries/TickMath.sol";

interface IFeesView {
    function launcherOf(address coin) external view returns (address);
}

interface ILaunchpadView {
    function poolKey(address coin) external view returns (PoolKey memory);
}

/// @title SleeveBuyback: creator fees that go to holders.
/// @notice When a creator picks "holders", their share of every trade fee comes here instead of to a wallet. Anyone can
///         call burn() to spend a coin's pot buying that coin from its pool and sending it to the dead address, so
///         every holder ends up owning a bigger share of a smaller supply. Nobody can take the ETH out any other way.
///         No owner. The fee contract is set once, by the deployer, at deploy time.
contract SleeveBuyback is IUnlockCallback {
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint256 public constant MIN_BURN = 0.002 ether; // smaller pots wait, so each burn is worth its gas

    IPoolManager public immutable poolManager;
    address public immutable deployer;
    address public fees;

    mapping(address => uint256) public pot; // ETH waiting to buy back each coin
    mapping(address => uint256) public burned; // coins bought back and burned so far

    event Funded(address indexed coin, uint256 eth);
    event Burned(address indexed coin, uint256 eth, uint256 coins);

    error NotAllowed();
    error TooSmall();

    constructor(address poolManager_) {
        poolManager = IPoolManager(poolManager_);
        deployer = msg.sender;
    }

    function setFees(address fees_) external {
        if (msg.sender != deployer || fees != address(0) || fees_ == address(0)) revert NotAllowed();
        fees = fees_;
    }

    /// @notice The fee contract adds a coin's holder share here.
    function fund(address coin) external payable {
        if (msg.sender != fees) revert NotAllowed();
        pot[coin] += msg.value;
        emit Funded(coin, msg.value);
    }

    /// @notice Buy the coin back with its whole pot and burn what comes out. Anyone can call it. minOut protects
    ///         against a sandwich; pass 0 to accept any amount.
    function burn(address coin, uint256 minOut) external returns (uint256 out) {
        uint256 amt = pot[coin];
        if (amt < MIN_BURN) revert TooSmall();
        pot[coin] = 0;
        PoolKey memory key = ILaunchpadView(IFeesView(fees).launcherOf(coin)).poolKey(coin);
        out = abi.decode(poolManager.unlock(abi.encode(key, amt)), (uint256));
        if (out < minOut) revert TooSmall();
        burned[coin] += out;
        emit Burned(coin, amt, out);
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert NotAllowed();
        (PoolKey memory key, uint256 amt) = abi.decode(data, (PoolKey, uint256));
        // An ordinary buy through the pool's hook: it pays the coin's usual fee like any other trade.
        BalanceDelta d = poolManager.swap(key, SwapParams(true, -int256(amt), TickMath.MIN_SQRT_PRICE + 1), "");
        poolManager.settle{value: uint256(uint128(-d.amount0()))}();
        uint256 got = uint256(uint128(d.amount1()));
        poolManager.take(key.currency1, DEAD, got);
        return abi.encode(got);
    }

    receive() external payable {
        if (msg.sender != address(poolManager)) revert NotAllowed();
    }
}
