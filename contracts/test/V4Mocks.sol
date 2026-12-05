// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {IPoolManager} from "../v4/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "../v4/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "../v4/types/PoolKey.sol";
import {Currency} from "../v4/types/Currency.sol";
import {BalanceDelta} from "../v4/types/BalanceDelta.sol";
import {SwapParams} from "../v4/types/PoolOperation.sol";
import {TickMath} from "../v4/libraries/TickMath.sol";

interface IERC20Like {
    function transferFrom(address, address, uint256) external returns (bool);
}

/// Test-only: CREATE2 deployer so the hook can land on an address with the right permission bits.
contract Create2Deployer {
    function deploy(bytes32 salt, bytes calldata code) external returns (address a) {
        bytes memory c = code;
        assembly {
            a := create2(0, add(c, 0x20), mload(c), salt)
        }
        require(a != address(0), "create2");
    }
}

/// Test-only swap router: exact in or exact out, either direction, ETH settled from msg.value.
contract TestRouter is IUnlockCallback {
    IPoolManager public immutable pm;

    constructor(address pm_) {
        pm = IPoolManager(pm_);
    }

    receive() external payable {}

    function swap(PoolKey calldata key, bool zeroForOne, int256 amountSpecified) external payable returns (int128, int128) {
        bytes memory r = pm.unlock(abi.encode(msg.sender, key, zeroForOne, amountSpecified));
        uint256 left = address(this).balance;
        if (left != 0) {
            (bool ok,) = msg.sender.call{value: left}("");
            require(ok, "refund");
        }
        return abi.decode(r, (int128, int128));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        require(msg.sender == address(pm), "pm");
        (address payer, PoolKey memory key, bool zeroForOne, int256 amt) =
            abi.decode(data, (address, PoolKey, bool, int256));
        uint160 limit = zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1;
        BalanceDelta d = pm.swap(key, SwapParams(zeroForOne, amt, limit), "");
        int128 a0 = d.amount0();
        int128 a1 = d.amount1();
        if (a0 < 0) pm.settle{value: uint128(-a0)}();
        if (a1 < 0) {
            pm.sync(key.currency1);
            IERC20Like(Currency.unwrap(key.currency1)).transferFrom(payer, address(pm), uint128(-a1));
            pm.settle();
        }
        if (a0 > 0) pm.take(key.currency0, payer, uint128(a0));
        if (a1 > 0) pm.take(key.currency1, payer, uint128(a1));
        return abi.encode(a0, a1);
    }
}

/// Test-only: a router for token/token pools (either side can be paid in).
contract TokenRouter is IUnlockCallback {
    IPoolManager public immutable pm;

    constructor(address pm_) {
        pm = IPoolManager(pm_);
    }

    function swap(PoolKey calldata key, bool zeroForOne, int256 amountSpecified) external returns (int128, int128) {
        return abi.decode(pm.unlock(abi.encode(msg.sender, key, zeroForOne, amountSpecified)), (int128, int128));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        require(msg.sender == address(pm), "pm");
        (address payer, PoolKey memory key, bool zeroForOne, int256 amt) =
            abi.decode(data, (address, PoolKey, bool, int256));
        uint160 limit = zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1;
        BalanceDelta d = pm.swap(key, SwapParams(zeroForOne, amt, limit), "");
        int128 a0 = d.amount0();
        int128 a1 = d.amount1();
        if (a0 < 0) { pm.sync(key.currency0); IERC20Like(Currency.unwrap(key.currency0)).transferFrom(payer, address(pm), uint128(-a0)); pm.settle(); }
        if (a1 < 0) { pm.sync(key.currency1); IERC20Like(Currency.unwrap(key.currency1)).transferFrom(payer, address(pm), uint128(-a1)); pm.settle(); }
        if (a0 > 0) pm.take(key.currency0, payer, uint128(a0));
        if (a1 > 0) pm.take(key.currency1, payer, uint128(a1));
        return abi.encode(a0, a1);
    }
}
