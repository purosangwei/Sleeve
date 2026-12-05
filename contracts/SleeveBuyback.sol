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
///         No owner. The fee contract is set once, by the deployer, at deploy time; the keeper is fixed at deploy.
contract SleeveBuyback is IUnlockCallback {
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint256 public constant MIN_BURN = 0.002 ether; // smaller pots wait, so each burn is worth its gas
    // Only the keeper burns, with a fair minimum it reads just before (so nobody can buy just ahead of a burn and sell
    // straight after it). If no burn has happened for OPEN_AFTER, anyone may trigger one, so a pot can never get stuck.
    uint256 public constant OPEN_AFTER = 3 days;

    IPoolManager public immutable poolManager;
    address public immutable deployer;
    address public immutable keeper;
    address public fees;

    mapping(address => uint256) public pot; // ETH waiting to buy back each coin
    mapping(address => uint256) public burned; // coins bought back and burned so far
    mapping(address => uint256) public lastBurn; // last burn (or the first funding) per coin

    event Funded(address indexed coin, uint256 eth);
    event Burned(address indexed coin, uint256 eth, uint256 coins);

    error NotAllowed();
    error TooSmall();

    constructor(address poolManager_, address keeper_) {
        poolManager = IPoolManager(poolManager_);
        deployer = msg.sender;
        keeper = keeper_;
    }

    function setFees(address fees_) external {
        if (msg.sender != deployer || fees != address(0) || fees_ == address(0)) revert NotAllowed();
        fees = fees_;
    }

    /// @notice The fee contract adds a coin's holder share here.
    function fund(address coin) external payable {
        if (msg.sender != fees) revert NotAllowed();
        if (lastBurn[coin] == 0) lastBurn[coin] = block.timestamp;
        pot[coin] += msg.value;
        emit Funded(coin, msg.value);
    }

    /// @notice Buy the coin back with its whole pot and burn what comes out. The keeper can call it at any time; anyone
    ///         else only after OPEN_AFTER without a burn. minOut protects against a sandwich.
    function burn(address coin, uint256 minOut) external returns (uint256 out) {
        if (msg.sender != keeper && block.timestamp < lastBurn[coin] + OPEN_AFTER) revert NotAllowed();
        uint256 amt = pot[coin];
        if (amt < MIN_BURN) revert TooSmall();
        pot[coin] = 0;
        lastBurn[coin] = block.timestamp;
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
