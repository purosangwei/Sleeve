// Networks Sleeve runs on. Mainnet fills in after its deploy (from deploykit/deployments/mainnet.json).
export const NETS = {
  sepolia: {
    id: 11155111, name: 'Sepolia', test: true,
    rpc: 'https://ethereum-sepolia-rpc.publicnode.com',
    explorer: 'https://sepolia.etherscan.io',
    launchpad: '0xf442fD2C56Ca07A8E9E7C460573353d93Ad960cc',
    alarm: '0xcE0A392945d0090785CDAE7bbb01Bf0C31B14004',
    buyback: '0x8b67ea5deb1E05B6c2F6D90C61E45A54a820a257',
    fromBlock: 12275075n,
    router: '0x3A9D48AB9751398BbFa63ad67599Bb04e4BdF98b',
    quoter: '0x61B3f2011A92d183C7dbaDBdA940a7555Ccf9227',
    stateView: '0xE1Dd9c3fA50EDB962E442f60DfBc432e24537E4C',
  },
  mainnet: {
    id: 1, name: 'Ethereum',
    rpc: 'https://ethereum-rpc.publicnode.com',
    explorer: 'https://etherscan.io',
    launchpad: null, // set after the mainnet deploy
    alarm: null,
    buyback: null,
    fromBlock: 0n,
    router: '0x66a9893cC07D91D95644AEDD05D03f95e1dBA8Af',
    quoter: '0x52F0E24D1c21C8A0cB1e5a5dD6198556BD9E1203',
    stateView: '0x7fFE42C4a5DEeA5b0feC41C94C136Cf115597227',
  },
};
export const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
export const START_TICKS = { 2: 200200, 3: 196200, 4: 193400, 5: 191200 };
export const TICK_SPACING = 200;
export const GATEWAY = '/ipfs/'; // the site's own server, which keeps a copy
