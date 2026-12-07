// Networks Sleeve runs on. Mainnet fills in after its deploy (from deploykit/deployments/mainnet.json).
export const NETS = {
  sepolia: {
    id: 11155111, name: 'Sepolia', test: true,
    rpc: 'https://ethereum-sepolia-rpc.publicnode.com',
    explorer: 'https://sepolia.etherscan.io',
    launchpad: '0xd819B5f61aa7c122891C3c96ED5B571255AC20CC',
    alarm: '0x3B815b55E761d702de9572CBDCC087d616eeEb6D',
    buyback: '0xa64FFDc5De84095B92fC16b71816567B7999a53B',
    fees: '0x494618af8A54DdaCd31DE982e768D306d6d191ba',
    ladder: '0xbF4f8b7865713E8910f05c39E483595f1BC13fAe',
    registry: '0x61424e4B2C82719B1c990654c0f8bB7c7D4312Ef',
    fromBlock: 12275337n,
    router: '0x3A9D48AB9751398BbFa63ad67599Bb04e4BdF98b',
    quoter: '0x61B3f2011A92d183C7dbaDBdA940a7555Ccf9227',
    stateView: '0xE1Dd9c3fA50EDB962E442f60DfBc432e24537E4C',
  },
  mainnet: {
    id: 1, name: 'Ethereum',
    rpc: 'https://ethereum-rpc.publicnode.com',
    logsRpc: 'https://gateway.tenderly.co/public/mainnet', // publicnode refuses history older than a few thousand blocks
    explorer: 'https://etherscan.io',
    launchpad: '0x4FA23B9Ccf1C966eb9E2152e123D1dE2647f60cc',
    alarm: '0x1d48A10C9f6d25Dec45afbCb92b1a7631620689c',
    buyback: '0x2c752207572865f92e4013392F7ba9D40B39472B',
    fees: '0x0cAb7A25f66770676f2d74D1FC62926F25A352DC',
    ladder: '0x3a51bFE23C2D4c26b55919a3e42Df3186d3Ba7a1',
    registry: '0x1538EB74616A256066F9e662c7A5374CAA25cD73',
    fromBlock: 26563859n,
    router: '0x66a9893cC07D91D95644AEDD05D03f95e1dBA8Af',
    quoter: '0x52F0E24D1c21C8A0cB1e5a5dD6198556BD9E1203',
    stateView: '0x7fFE42C4a5DEeA5b0feC41C94C136Cf115597227',
  },
};
export const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
export const START_TICKS = { 2: 200200, 3: 196200, 4: 193400, 5: 191200 };
export const TICK_SPACING = 200;
export const GATEWAY = '/ipfs/'; // the site's own server, which keeps a copy
