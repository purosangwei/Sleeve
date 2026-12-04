// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {HashSig} from "../HashSig.sol";
import {QAlarmBase} from "../QAlarm.sol";

/// Test-only alarm whose canary is a key the tests know, so tripping can be exercised.
contract QAlarmTest is QAlarmBase {
    constructor(address canary_, address vault_, address meter_) QAlarmBase(canary_, vault_, meter_) {}
}

/// Test-only owner that can call the alarm's owner functions.
contract OwnerProxy {
    function exec(address target, bytes calldata data) external returns (bool ok) {
        (ok,) = target.call(data);
    }

    receive() external payable {}
}

contract HashSigHarness {
    function recoverRoot(
        bytes32 pubSeed,
        bytes32 digest,
        uint256 leaf,
        bytes32[67] calldata sig,
        bytes32[8] calldata proof
    ) external pure returns (bytes32) {
        return HashSig.recoverRoot(pubSeed, digest, leaf, sig, proof);
    }
}

contract MockToken {
    mapping(address => uint256) public balanceOf;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

/// Token that returns nothing from transfer, like USDT.
contract MockTokenNoReturn {
    mapping(address => uint256) public balanceOf;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function transfer(address to, uint256 amount) external {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
    }
}

/// Token whose transfer returns false.
contract MockTokenFalse {
    function transfer(address, uint256) external pure returns (bool) {
        return false;
    }
}

/// Receiver that tries to re-enter the vault with whatever calldata it was primed with.
contract Reenterer {
    address public vault;
    bytes public payload;
    bool public reenterWorked;

    function prime(address vault_, bytes calldata payload_) external {
        vault = vault_;
        payload = payload_;
    }

    receive() external payable {
        (bool ok,) = vault.call(payload);
        reenterWorked = ok;
    }
}
