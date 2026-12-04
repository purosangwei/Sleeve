// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

interface ISellDesk {
    function sellFor(address holder, uint256 amount, uint256 minEthOut, address to) external returns (uint256);
}

interface IKeyRegistry {
    function isLocked(address holder) external view returns (bool);
    function consume(address holder, bytes32 action, uint256 leaf, bytes32[67] calldata sig, bytes32[8] calldata proof)
        external;
}

/// @title QToken: an ERC-20 with a Q-day switch.
/// @notice Every Sleeve coin reads one shared KeyRegistry. Until Q-day nothing changes: normal
///         wallets, normal trading. When the alarm trips (or a holder locks early), a registered
///         holder's balance only moves with their hash-based signature, so a cracked wallet key
///         is useless. Unregistered holders and contracts (pools, vaults) are never locked.
contract QToken {
    string public name;
    string public symbol;
    /// @notice Link to the coin's image and links (an ipfs:// JSON file with image, description, website, x, telegram), or empty.
    string public tokenURI;
    uint8 public constant decimals = 18;
    uint256 public immutable totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    IKeyRegistry public immutable registry;
    address public immutable launcher; // the Sleeve launchpad that made this coin; it also sells for locked holders

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);
    event QTransfer(address indexed from, address indexed to, uint256 value, uint256 leaf);
    event QSell(address indexed from, address indexed to, uint256 amount, uint256 ethOut, uint256 leaf);

    error Locked();
    error BadAction();
    error Insufficient();

    constructor(string memory name_, string memory symbol_, string memory uri_, uint256 supply, address to, address registry_) {
        // A missing registry would make every transfer revert; refuse to deploy without one.
        if (registry_.code.length == 0) revert BadAction();
        name = name_;
        symbol = symbol_;
        tokenURI = uri_;
        totalSupply = supply;
        registry = IKeyRegistry(registry_);
        launcher = msg.sender;
        balanceOf[to] = supply;
        emit Transfer(address(0), to, supply);
    }

    function isLocked(address holder) public view returns (bool) {
        return registry.isLocked(holder);
    }

    /// @notice What a holder signs to send `amount` to `to` with their hash-based key.
    function transferAction(address to, uint256 amount) public pure returns (bytes32) {
        return keccak256(abi.encode("transfer", to, amount));
    }

    /// @notice What a holder signs to sell `amount` for at least `minEthOut` ETH, paid to `to`, before `deadline`.
    function sellAction(uint256 amount, uint256 minEthOut, address to, uint256 deadline) public pure returns (bytes32) {
        return keccak256(abi.encode("sell", amount, minEthOut, to, deadline));
    }

    // ---------------- ERC-20 ----------------

    function transfer(address to, uint256 value) external returns (bool) {
        if (isLocked(msg.sender)) revert Locked();
        _move(msg.sender, to, value);
        return true;
    }

    function approve(address spender, uint256 value) external returns (bool) {
        if (isLocked(msg.sender)) revert Locked();
        allowance[msg.sender][spender] = value;
        emit Approval(msg.sender, spender, value);
        return true;
    }

    function transferFrom(address from, address to, uint256 value) external returns (bool) {
        if (isLocked(from)) revert Locked();
        uint256 a = allowance[from][msg.sender];
        if (a != type(uint256).max) {
            if (a < value) revert Insufficient();
            allowance[from][msg.sender] = a - value;
        }
        _move(from, to, value);
        return true;
    }

    /// @notice Send with a hash-based signature. Anyone may relay it; the signature alone authorises it.
    function qTransfer(
        address holder,
        address to,
        uint256 amount,
        uint256 leaf,
        bytes32[67] calldata sig,
        bytes32[8] calldata proof
    ) external {
        if (to == address(0)) revert BadAction();
        registry.consume(holder, transferAction(to, amount), leaf, sig, proof);
        _move(holder, to, amount);
        emit QTransfer(holder, to, amount, leaf);
    }

    /// @notice Sell straight into the coin's pool with a hash-based signature, in one step. The signature fixes the
    ///         amount, the least ETH accepted, who gets it and a deadline, so a relayer can't sell it cheap.
    function qSell(
        address holder,
        uint256 amount,
        uint256 minEthOut,
        address to,
        uint256 deadline,
        uint256 leaf,
        bytes32[67] calldata sig,
        bytes32[8] calldata proof
    ) external returns (uint256 ethOut) {
        if (block.timestamp > deadline || to == address(0)) revert BadAction();
        registry.consume(holder, sellAction(amount, minEthOut, to, deadline), leaf, sig, proof);
        _move(holder, launcher, amount);
        ethOut = ISellDesk(launcher).sellFor(holder, amount, minEthOut, to);
        emit QSell(holder, to, amount, ethOut, leaf);
    }

    function _move(address from, address to, uint256 value) private {
        uint256 b = balanceOf[from];
        if (b < value) revert Insufficient();
        unchecked {
            balanceOf[from] = b - value;
        }
        balanceOf[to] += value;
        emit Transfer(from, to, value);
    }
}
