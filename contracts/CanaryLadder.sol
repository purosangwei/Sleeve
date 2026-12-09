// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

/// @title CanaryLadder: graded early warning that elliptic-curve keys are falling.
/// @notice QAlarm watches one secp256k1 canary, so it only trips once breaking a 256-bit key is
///         worth doing. That is a true signal but a late one. This ladder puts canaries on the
///         smaller Koblitz curves below it, so the cheap rungs go first and holders get warning
///         while there is still time to move.
///
///           rung 0  secp160k1   ~80-bit generic security
///           rung 1  secp192k1   ~96-bit
///           rung 2  secp224k1  ~112-bit
///           QAlarm  secp256k1  ~128-bit
///
///         Every rung is the same shape of problem as secp256k1 (a Koblitz curve, y^2 = x^3 + b,
///         a = 0), so a structural attack on the family lights the low rungs up first.
///
///         Each canary point has an x-coordinate derived from a hash of a fixed tag, checked on
///         curve at deploy, so nobody knows any rung's private key. A rung is tripped by proving
///         knowledge of that key: the claimant supplies k and the contract checks k*G equals the
///         canary point. There is no ecrecover and no signature here, so unlike QAlarm this
///         cannot be silenced by installing code on the canary address, and EIP-8151 does not
///         touch it.
library ShortW {
    /// @notice Is (x, y) on y^2 = x^3 + b over F_p? Infinity is not a valid canary.
    function onCurve(uint256 p, uint256 b, uint256 x, uint256 y) internal pure returns (bool) {
        if (x >= p || y >= p) return false;
        return mulmod(y, y, p) == addmod(mulmod(mulmod(x, x, p), x, p), b, p);
    }

    /// @notice Does k*G equal the affine point (px, py)?
    /// @dev    Jacobian double-and-add with mixed addition, then an equality test by
    ///         cross-multiplying against z, so no modular inversion is needed.
    ///         a = 0 throughout, which is what makes the doubling formula this short.
    function isDiscreteLog(uint256 p, uint256 gx, uint256 gy, uint256 k, uint256 px, uint256 py)
        internal
        pure
        returns (bool)
    {
        if (k == 0) return false;
        uint256 x;
        uint256 y;
        uint256 z; // z == 0 means the point at infinity
        unchecked {
            // Most significant bit first; the first set bit seeds the accumulator with G.
            uint256 bit = 1 << 255;
            while (bit != 0 && k & bit == 0) bit >>= 1;
            (x, y, z) = (gx, gy, 1);
            bit >>= 1;
            while (bit != 0) {
                (x, y, z) = _double(p, x, y, z);
                if (k & bit != 0) (x, y, z) = _addAffine(p, x, y, z, gx, gy);
                bit >>= 1;
            }
        }
        if (z == 0) return false;
        // (x : y : z) equals affine (px, py) when x == px*z^2 and y == py*z^3.
        uint256 zz = mulmod(z, z, p);
        if (x != mulmod(px, zz, p)) return false;
        return y == mulmod(py, mulmod(zz, z, p), p);
    }

    /// @dev dbl-2009-l, the standard doubling for a = 0.
    function _double(uint256 p, uint256 x, uint256 y, uint256 z)
        private
        pure
        returns (uint256, uint256, uint256)
    {
        if (z == 0 || y == 0) return (0, 0, 0);
        uint256 a = mulmod(x, x, p);
        uint256 b = mulmod(y, y, p);
        uint256 c = mulmod(b, b, p);
        uint256 t = addmod(x, b, p);
        uint256 d = mulmod(2, addmod(mulmod(t, t, p), p - addmod(a, c, p), p), p);
        uint256 e = mulmod(3, a, p);
        uint256 f = mulmod(e, e, p);
        uint256 x3 = addmod(f, p - mulmod(2, d, p) % p, p);
        uint256 y3 = addmod(mulmod(e, addmod(d, p - x3, p), p), p - mulmod(8, c, p) % p, p);
        uint256 z3 = mulmod(2, mulmod(y, z, p), p);
        return (x3, y3, z3);
    }

    /// @dev madd-2007-bl: Jacobian + affine. Falls back to doubling when the inputs coincide.
    function _addAffine(uint256 p, uint256 x1, uint256 y1, uint256 z1, uint256 x2, uint256 y2)
        private
        pure
        returns (uint256, uint256, uint256)
    {
        if (z1 == 0) return (x2, y2, 1);
        uint256 z1z1 = mulmod(z1, z1, p);
        uint256 u2 = mulmod(x2, z1z1, p);
        uint256 s2 = mulmod(y2, mulmod(z1, z1z1, p), p);
        if (u2 == x1) {
            if (s2 == y1) return _double(p, x1, y1, z1);
            return (0, 0, 0); // P + (-P) = infinity
        }
        uint256 h = addmod(u2, p - x1, p);
        uint256 hh = mulmod(h, h, p);
        uint256 i = mulmod(4, hh, p);
        uint256 j = mulmod(h, i, p);
        uint256 r = mulmod(2, addmod(s2, p - y1, p), p);
        uint256 v = mulmod(x1, i, p);
        uint256 x3 = addmod(mulmod(r, r, p), p - addmod(j, mulmod(2, v, p), p), p);
        uint256 y3 = addmod(mulmod(r, addmod(v, p - x3, p), p), p - mulmod(2, mulmod(y1, j, p), p) % p, p);
        uint256 t = addmod(z1, h, p);
        uint256 z3 = addmod(mulmod(t, t, p), p - addmod(z1z1, hh, p), p);
        return (x3, y3, z3);
    }
}

contract CanaryLadder {
    struct Rung {
        uint256 p; // field prime
        uint256 b; // curve constant, y^2 = x^3 + b
        uint256 gx;
        uint256 gy;
        uint256 cx; // canary point, x from a hash of TAG
        uint256 cy;
        uint16 bits; // generic security level, for readers
        bool tripped;
        uint64 trippedAt;
        uint256 bounty;
    }

    /// @notice The reveal must sit at least this many blocks behind its commit, so nobody can
    ///         watch a reveal in the mempool and take the bounty with a fresh commit of their own.
    uint256 public constant COMMIT_DELAY = 12;
    string public constant TAG = "Sleeve canary ladder v1: nothing up our sleeve";

    Rung[] private _rungs;
    /// @notice commitment hash => block it was made in.
    mapping(bytes32 => uint256) public committedAt;

    event Committed(bytes32 indexed commitment, address indexed by);
    event Funded(uint8 indexed rung, address indexed from, uint256 amount);
    event Tripped(uint8 indexed rung, uint16 bits, address indexed recipient, uint256 bounty);

    error BadRung();
    error AlreadyTripped();
    error NotOnCurve();
    error NoCommitment();
    error TooSoon();
    error WrongKey();
    error TransferFailed();

    /// @param packed For each rung: p, b, gx, gy, cx, cy, bits. The canary coordinates are checked
    ///        on curve here, so a rung whose point was fabricated cannot be installed.
    constructor(uint256[7][] memory packed) {
        for (uint256 i = 0; i < packed.length; ++i) {
            uint256[7] memory r = packed[i];
            if (!ShortW.onCurve(r[0], r[1], r[4], r[5])) revert NotOnCurve();
            if (!ShortW.onCurve(r[0], r[1], r[2], r[3])) revert NotOnCurve();
            _rungs.push(
                Rung({
                    p: r[0],
                    b: r[1],
                    gx: r[2],
                    gy: r[3],
                    cx: r[4],
                    cy: r[5],
                    bits: uint16(r[6]),
                    tripped: false,
                    trippedAt: 0,
                    bounty: 0
                })
            );
        }
    }

    function count() external view returns (uint256) {
        return _rungs.length;
    }

    function rung(uint8 i) external view returns (Rung memory) {
        if (i >= _rungs.length) revert BadRung();
        return _rungs[i];
    }

    /// @notice The security level of the strongest rung broken so far, or 0 if none. A coin reads
    ///         this to decide how worried to be: 80 is a warning, 112 means the next one is Sleeve's.
    function brokenBits() external view returns (uint16 highest) {
        for (uint256 i = 0; i < _rungs.length; ++i) {
            if (_rungs[i].tripped && _rungs[i].bits > highest) highest = _rungs[i].bits;
        }
    }

    /// @notice True once any rung has gone. Deliberately cheap for other contracts to read.
    function anyTripped() external view returns (bool) {
        for (uint256 i = 0; i < _rungs.length; ++i) {
            if (_rungs[i].tripped) return true;
        }
        return false;
    }

    function fund(uint8 i) external payable {
        if (i >= _rungs.length) revert BadRung();
        if (_rungs[i].tripped) revert AlreadyTripped();
        _rungs[i].bounty += msg.value;
        emit Funded(i, msg.sender, msg.value);
    }

    /// @notice What to commit to before revealing a key.
    function commitment(uint8 i, uint256 k, address recipient, bytes32 salt) public pure returns (bytes32) {
        return keccak256(abi.encode("CanaryLadder.trip", i, k, recipient, salt));
    }

    /// @notice Step one: publish the hash. Reveals nothing, and starts the clock.
    function commit(bytes32 h) external {
        if (committedAt[h] == 0) {
            committedAt[h] = block.number;
            emit Committed(h, msg.sender);
        }
    }

    /// @notice Step two, at least COMMIT_DELAY blocks later: show the key and take the bounty.
    ///         Anyone can send this transaction; the bounty goes to `recipient`, which was fixed
    ///         at commit time.
    function trip(uint8 i, uint256 k, address recipient, bytes32 salt) external {
        if (i >= _rungs.length) revert BadRung();
        Rung storage r = _rungs[i];
        if (r.tripped) revert AlreadyTripped();

        bytes32 h = commitment(i, k, recipient, salt);
        uint256 at = committedAt[h];
        if (at == 0) revert NoCommitment();
        if (block.number < at + COMMIT_DELAY) revert TooSoon();

        if (!ShortW.isDiscreteLog(r.p, r.gx, r.gy, k, r.cx, r.cy)) revert WrongKey();

        r.tripped = true;
        r.trippedAt = uint64(block.timestamp);
        uint256 bounty = r.bounty;
        r.bounty = 0;
        emit Tripped(i, r.bits, recipient, bounty);
        if (bounty != 0) {
            (bool ok,) = recipient.call{value: bounty}("");
            if (!ok) revert TransferFailed();
        }
    }
}
