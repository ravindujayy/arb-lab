import type { ArbSettings, LiveGateThresholds, LiveHardLimits, RiskItem } from './types.ts';

export const ARBITRUM_CHAIN_ID = 42161;

export const ADDRESSES = {
  WETH: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1',
  USDC: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
  QUOTER_V2: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e',
  SWAP_ROUTER_02: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45',
  BALANCER_VAULT: '0xBA12222222228d8Ba445958a75a0704d566BF2C8',
  MULTICALL3: '0xcA11bde05977b3631167028862bE2a173976CA11',
  // Official Uniswap V3 Factory on Arbitrum One (used read-only to resolve pool addresses)
  UNISWAP_V3_FACTORY: '0x1F98431c8aD98523631AE4a59f267346ea31F984',
} as const;

export const ADDRESS_LIST = [
  { label: 'WETH', address: ADDRESSES.WETH, note: '18 decimals' },
  { label: 'USDC', address: ADDRESSES.USDC, note: 'Native · 6 decimals' },
  { label: 'Uniswap V3 QuoterV2', address: ADDRESSES.QUOTER_V2, note: 'Read-only quotes' },
  { label: 'SwapRouter02', address: ADDRESSES.SWAP_ROUTER_02, note: 'Execution router' },
  { label: 'Balancer Vault', address: ADDRESSES.BALANCER_VAULT, note: 'Flash-loan source' },
  { label: 'Multicall3', address: ADDRESSES.MULTICALL3, note: 'Batched RPC calls' },
] as const;

export const WETH_DECIMALS = 18;
export const USDC_DECIMALS = 6;
export const DEFAULT_RPC_URL = 'https://arb1.arbitrum.io/rpc';

export const DEFAULT_SETTINGS: ArbSettings = {
  rpcUrl: DEFAULT_RPC_URL,
  wsUrl: '',
  useServerProxy: true,
  tradeSizesText: '0.05, 0.1, 0.25, 0.5, 1, 2, 5',
  feeTiersText: '500, 3000',
  gasUnits: 600000,
  flashLoanFeePct: 0,
  slippageBufferPct: 0.05,
  uncertaintyBufferWeth: 0.00005,
  minNetProfitWeth: 0.0001,
};

export const PAPER_STORAGE_KEY = 'arb_lab_paper_history_v1';

export const DEFAULT_THRESHOLDS: LiveGateThresholds = {
  minPaperDays: 7,
  minTrades: 30,
  minWinRatePct: 55,
  maxDrawdownPct: 20,
  minSurvival1Pct: 50,
};

export const DEFAULT_HARD_LIMITS: LiveHardLimits = {
  maxFlashLoanWeth: 2,
  maxGasCostPerTxWeth: 0.002,
  maxTotalGasPerDayWeth: 0.01,
  maxConsecutiveReverts: 3,
};

export const CONFIRMATION_PHRASE = 'I understand I can lose money';

export const MULTICALL3_ABI = [
  'function aggregate3(tuple(address target, bool allowFailure, bytes callData)[] calls) payable returns (tuple(bool success, bytes returnData)[] returnData)',
  'function getBlockNumber() view returns (uint256 blockNumber)',
  'function getCurrentBlockTimestamp() view returns (uint256 timestamp)',
  'function getBasefee() view returns (uint256 basefee)',
];

export const QUOTER_V2_ABI = [
  'function quoteExactInputSingle(tuple(address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)',
];

export const UNISWAP_V3_FACTORY_ABI = [
  'function getPool(address tokenA, address tokenB, uint24 fee) view returns (address pool)',
];

export const UNISWAP_V3_POOL_ABI = [
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function fee() view returns (uint24)',
  'function liquidity() view returns (uint128)',
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
];

export const ERC20_BALANCE_ABI = [
  'function balanceOf(address account) view returns (uint256)',
];

export const BALANCER_VAULT_ABI = [
  'function getProtocolFeesCollector() view returns (address)',
];

export const BALANCER_FEES_COLLECTOR_ABI = [
  'function getFlashLoanFeePercentage() view returns (uint256)',
];

export const UNISWAP_V3_POOL_SWAP_TOPIC =
  '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67';

export const ARBSYS_ADDRESS = '0x0000000000000000000000000000000000000064';

export const ARBSYS_ABI = [
  'function arbBlockNumber() view returns (uint256)',
];

// Verified Arbitrum One DEX execution routers used strictly in isolated stateOverride shadow simulations
export const EXECUTION_ROUTERS = {
  UNIV3_SWAP_ROUTER_02: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45',
  SUSHIV3_SWAP_ROUTER: '0x8A21F6768C1f8075791D08546Dadf6daA0bE820c',
  CAMELOT_V3_SWAP_ROUTER: '0x1F721E2E82F6676FCE4eA07A5958cF098D339e18',
  PANCAKE_V3_SWAP_ROUTER: '0x1b81D678ffb9C0263b24A97847620C99d213eB14',
} as const;

// Empty address injected strictly via eth_call/eth_estimateGas stateOverride (never deployed to mainnet)
export const SHADOW_SIM_ADDRESS = '0x5ad0000000000000000000000000000000004216';
// Verified balanceOf mapping slot on Arbitrum One WETH (0x82aF49447D8a07e3bd95BD0d56f35241523fBab1)
export const WETH_BALANCE_SLOT = 51;

// Official Arbitrum Nitro precompiles for exact L1 data-posting fee & L2 gas estimation
export const ARB_NODE_INTERFACE_ADDRESS = '0x00000000000000000000000000000000000000C8';
export const ARB_NODE_INTERFACE_ABI = [
  'function gasEstimateL1Component(address to, bool contractCreation, bytes data) payable returns (uint64 gasEstimateForL1, uint256 baseFee, uint256 l1BaseFeeEstimate)',
];
export const ARB_GAS_INFO_ADDRESS = '0x000000000000000000000000000000000000006C';
export const ARB_GAS_INFO_ABI = [
  'function getL1BaseFeeEstimate() view returns (uint256)',
];

export const DEX_REGISTRY = {
  UNISWAP_V3: {
    name: 'Uniswap V3',
    factory: '0x1F98431c8aD98523631AE4a59f267346ea31F984',
    quoter: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e',
    feeTiers: [100, 500, 3000, 10000] as const,
  },
  CAMELOT_V3: {
    name: 'Camelot V3',
    factory: '0x1a3c9B1d2F0529D97f2afC5136Cc23e58f1FD35B',
    quoter: '0x0Fc73040b26E9bC8514fA028D998E73A254Fa76E',
  },
  CAMELOT_V4: {
    name: 'Camelot V4',
    factory: '0xBefC4b405041c5833f53412fF997ed2f697a2f37',
    quoter: '0xFe24b2cDfF01B644995bc248bA8497467d688F7B',
  },
  CAMELOT_V2: {
    name: 'Camelot V2',
    factory: '0x6EcCab422D763aC031210895C81787E87B43A652',
    router: '0xc873fEcbd354f5A56E00E710B90EF4201db2448d',
  },
  SUSHISWAP_V3: {
    name: 'SushiSwap V3',
    factory: '0x1af415a1EbA07a4986a52B6f2e7dE7003D82231e',
    quoter: '0x0524E833cCD057e4d7A296e3aaAb9f7675964Ce1',
    feeTiers: [100, 500, 3000, 10000] as const,
  },
  PANCAKESWAP_V3: {
    name: 'PancakeSwap V3',
    factory: '0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865',
    quoter: '0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997',
    feeTiers: [100, 500, 2500, 10000] as const,
  },
  SUSHISWAP_V2: {
    name: 'SushiSwap V2',
    factory: '0xc35DADB65012eC5796536bD9864eD8773aBc74C4',
  },
  RAMSES_CL: {
    name: 'Ramses CL',
    factory: '0xAA2cd7477c451E703f3B9Ba5663334914763edF8',
    quoter: '0x403Bf94fe505cA0F0b1563C350B57dCeC8303ECd',
    feeTiers: [50, 100, 250, 500, 3000, 10000] as const,
  },
  RAMSES_V2_LEGACY: {
    name: 'Ramses V2',
    factory: '0xADd32480630A16dfAcEe6eeFcB3ab2181449Dc3B',
  },
} as const;

export const ALGEBRA_FACTORY_ABI = [
  'function poolByPair(address tokenA, address tokenB) view returns (address pool)',
];

export const ALGEBRA_V2_POOL_ABI = [
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function liquidity() view returns (uint128)',
  'function globalState() view returns (uint160 price, int24 tick, uint16 fee, uint16 timepointIndex, uint8 communityFeeToken0, uint8 communityFeeToken1, bool unlocked)',
];

export const ALGEBRA_V4_POOL_ABI = [
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function liquidity() view returns (uint128)',
  'function globalState() view returns (uint160 price, int24 tick, uint16 lastFee, uint8 pluginConfig, uint16 communityFee, bool unlocked)',
];

export const ALGEBRA_QUOTER_ABI = [
  'function quoteExactInputSingle(address tokenIn, address tokenOut, uint256 amountIn, uint160 limitSqrtPrice) returns (uint256 amountOut, uint16 fee)',
];

export const ALGEBRA_INTEGRAL_QUOTER_ABI = [
  'function quoteExactInputSingle(tuple(address tokenIn, address tokenOut, uint256 amountIn, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)',
];

export const V2_FACTORY_ABI = [
  'function getPair(address tokenA, address tokenB) view returns (address pair)',
];

export const V2_POOL_ABI = [
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)',
];

export const CAMELOT_V2_POOL_ABI = [
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint16 token0FeePercent, uint16 token1FeePercent)',
  'function stableSwap() view returns (bool)',
];

export const CAMELOT_V2_ROUTER_ABI = [
  'function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)',
];

export const RAMSES_V2_FACTORY_ABI = [
  'function getPair(address tokenA, address tokenB, bool stable) view returns (address pair)',
];

export const RAMSES_V2_POOL_ABI = [
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function getReserves() view returns (uint256 reserve0, uint256 reserve1, uint256 blockTimestampLast)',
];

export const OWNABLE_ABI = [
  'function owner() view returns (address)',
];

export const RISK_ITEMS: RiskItem[] = [
  {
    id: 'competition_mev',
    title: 'Competition and MEV',
    detail:
      'Arbitrum One arbitrage is heavily contested by colocated professional bots, low-latency searchers, and MEV systems. Retail browser setups almost always see opportunities after they have already been taken.',
  },
  {
    id: 'failed_tx_gas',
    title: 'Failed-transaction gas',
    detail:
      'Even when an atomic arbitrage transaction reverts to protect principal, you still pay gas for the reverted execution. Repeated reverts can steadily drain your gas wallet.',
  },
  {
    id: 'stale_quotes',
    title: 'Stale quotes',
    detail:
      'RPC responses reflect a past or fast-moving state. Between quoting, simulation, signing, and inclusion, pool prices routinely move and turn apparent profits into reverts.',
  },
  {
    id: 'gas_spikes',
    title: 'Gas spikes',
    detail:
      'L2 execution gas and L1 data-posting fees can spike unexpectedly during volatility. A gas estimate taken moments earlier may severely understate the true cost of landing a transaction.',
  },
  {
    id: 'token_risk',
    title: 'Token risk',
    detail:
      'Smart contract bugs, depegs (e.g., USDC), freeze/blacklist functions, or mismatched token standards (bridged USDC.e vs native USDC) can cause unexpected losses or stuck balances.',
  },
  {
    id: 'unaudited_contract',
    title: 'Unaudited contract',
    detail:
      'The reference FlashArb contract in this app is for learning only and has not been professionally audited. Deploying unaudited code to mainnet exposes funds to critical bugs or exploits.',
  },
  {
    id: 'separate_wallet',
    title: 'Use a separate wallet',
    detail:
      'Never connect your primary wallet or store significant holdings in an experimental bot wallet. Use a dedicated wallet funded strictly with a small amount of ETH for gas only.',
  },
  {
    id: 'verify_addresses',
    title: 'Verify every address in official docs',
    detail:
      'Always cross-check WETH, USDC, Uniswap V3, Balancer Vault, and Multicall3 addresses directly against official protocol documentation and Arbiscan before deploying or interacting.',
  },
  {
    id: 'paper_vs_live',
    title: 'Paper results may not match live results',
    detail:
      'Simulated latency, estimated gas, and QuoterV2 re-quotes cannot model real mempool contention, sequencer ordering, exact L1 fee charges, or execution slippage. Profitable paper runs do not guarantee live profit.',
  },
];

export const SOLIDITY_FLASH_ARB = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @notice Minimal Balancer V2 Vault flash-loan interface.
interface IBalancerVault {
    function flashLoan(
        address recipient,
        IERC20[] memory tokens,
        uint256[] memory amounts,
        bytes memory userData
    ) external;
}

/// @notice Minimal Uniswap V3 SwapRouter02 interface (no deadline field in V3SwapRouter).
interface ISwapRouter02 {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params)
        external
        payable
        returns (uint256 amountOut);
}

/// @title FlashArb
/// @notice Learning-oriented atomic WETH/USDC arbitrage contract on Arbitrum One.
/// @dev Borrows WETH from the Balancer Vault, swaps WETH -> USDC on tierA, swaps
///      USDC -> WETH on tierB, and reverts unless final WETH >= loan + fee + minProfit.
///      NOT AUDITED. Test thoroughly on an Anvil fork before considering any real funds.
contract FlashArb is Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    IBalancerVault public immutable vault;
    ISwapRouter02 public immutable router;
    IERC20 public immutable weth;
    IERC20 public immutable usdc;

    bool private _inExecution;

    struct ArbParams {
        uint24 feeTierA;
        uint24 feeTierB;
        uint256 minUsdcOut;
        uint256 minProfit;
    }

    error NotVault();
    error NotInExecution();
    error InvalidFeeTiers();
    error InvalidLoanArray();
    error InvalidRecipient();
    error ZeroAmount();
    error InsufficientProfit(uint256 received, uint256 required);

    event ArbExecuted(
        uint256 indexed loanAmount,
        uint24 feeTierA,
        uint24 feeTierB,
        uint256 flashLoanFee,
        uint256 netProfit
    );

    event Withdrawn(address indexed token, address indexed to, uint256 amount);

    /// @param vault_ Balancer V2 Vault (Arbitrum One: 0xBA12222222228d8Ba445958a75a0704d566BF2C8)
    /// @param router_ Uniswap V3 SwapRouter02 (Arbitrum One: 0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45)
    /// @param weth_ WETH token (Arbitrum One: 0x82aF49447D8a07e3bd95BD0d56f35241523fBab1)
    /// @param usdc_ Native USDC token (Arbitrum One: 0xaf88d065e77c8cC2239327C5EDb3A432268e5831)
    constructor(
        address vault_,
        address router_,
        address weth_,
        address usdc_
    ) Ownable(msg.sender) {
        vault = IBalancerVault(vault_);
        router = ISwapRouter02(router_);
        weth = IERC20(weth_);
        usdc = IERC20(usdc_);
    }

    /// @notice Initiates a Balancer flash loan and executes a two-leg Uniswap V3 swap.
    /// @param loanAmount Amount of WETH (wei) to borrow.
    /// @param feeTierA Pool fee tier for WETH -> USDC (e.g., 500 or 3000).
    /// @param feeTierB Pool fee tier for USDC -> WETH (must differ from feeTierA).
    /// @param minUsdcOut Minimum USDC out on leg 1 (basic intermediate slippage guard).
    /// @param minProfit Minimum net WETH profit required above loan + flash-loan fee.
    function execute(
        uint256 loanAmount,
        uint24 feeTierA,
        uint24 feeTierB,
        uint256 minUsdcOut,
        uint256 minProfit
    ) external onlyOwner nonReentrant {
        if (loanAmount == 0) revert ZeroAmount();
        if (feeTierA == feeTierB) revert InvalidFeeTiers();

        IERC20[] memory tokens = new IERC20[](1);
        tokens[0] = weth;

        uint256[] memory amounts = new uint256[](1);
        amounts[0] = loanAmount;

        bytes memory userData = abi.encode(
            ArbParams({
                feeTierA: feeTierA,
                feeTierB: feeTierB,
                minUsdcOut: minUsdcOut,
                minProfit: minProfit
            })
        );

        _inExecution = true;
        vault.flashLoan(address(this), tokens, amounts, userData);
        _inExecution = false;
    }

    /// @notice Callback invoked by the Balancer Vault during execute().
    /// @dev Callable strictly by the configured Vault and only while _inExecution is true.
    function receiveFlashLoan(
        IERC20[] memory tokens,
        uint256[] memory amounts,
        uint256[] memory feeAmounts,
        bytes memory userData
    ) external {
        if (msg.sender != address(vault)) revert NotVault();
        if (!_inExecution) revert NotInExecution();
        if (tokens.length != 1 || amounts.length != 1 || feeAmounts.length != 1) {
            revert InvalidLoanArray();
        }
        if (address(tokens[0]) != address(weth)) revert InvalidLoanArray();

        ArbParams memory params = abi.decode(userData, (ArbParams));
        uint256 loanAmount = amounts[0];
        uint256 flashFee = feeAmounts[0];
        uint256 repayAmount = loanAmount + flashFee;
        uint256 minFinalWeth = repayAmount + params.minProfit;

        // Leg 1: WETH -> USDC on feeTierA (forceApprove resets allowance safely in OZ v5)
        weth.forceApprove(address(router), loanAmount);
        uint256 usdcOut = router.exactInputSingle(
            ISwapRouter02.ExactInputSingleParams({
                tokenIn: address(weth),
                tokenOut: address(usdc),
                fee: params.feeTierA,
                recipient: address(this),
                amountIn: loanAmount,
                amountOutMinimum: params.minUsdcOut,
                sqrtPriceLimitX96: 0
            })
        );
        weth.forceApprove(address(router), 0);

        // Leg 2: USDC -> WETH on feeTierB with amountOutMinimum enforcing profit floor
        usdc.forceApprove(address(router), usdcOut);
        uint256 wethOut = router.exactInputSingle(
            ISwapRouter02.ExactInputSingleParams({
                tokenIn: address(usdc),
                tokenOut: address(weth),
                fee: params.feeTierB,
                recipient: address(this),
                amountIn: usdcOut,
                amountOutMinimum: minFinalWeth,
                sqrtPriceLimitX96: 0
            })
        );
        usdc.forceApprove(address(router), 0);

        if (wethOut < minFinalWeth) {
            revert InsufficientProfit(wethOut, minFinalWeth);
        }

        // Repay Balancer Vault principal + fee
        weth.safeTransfer(address(vault), repayAmount);

        emit ArbExecuted(
            loanAmount,
            params.feeTierA,
            params.feeTierB,
            flashFee,
            wethOut - repayAmount
        );
    }

    /// @notice Withdraws accumulated ERC-20 tokens (e.g., WETH profit) to a chosen address.
    /// @param token ERC-20 token contract address.
    /// @param to Recipient address (must be non-zero).
    /// @param amount Amount in token base units.
    function withdraw(
        address token,
        address to,
        uint256 amount
    ) external onlyOwner nonReentrant {
        if (to == address(0)) revert InvalidRecipient();
        if (amount == 0) revert ZeroAmount();
        IERC20(token).safeTransfer(to, amount);
        emit Withdrawn(token, to, amount);
    }
}`;

export const FOUNDRY_FORK_TEST = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {FlashArb} from "../src/FlashArb.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @notice Fork test suite for FlashArb on Arbitrum One.
/// @dev Run with: forge test --fork-url $ARBITRUM_RPC_URL -vv
contract FlashArbForkTest is Test {
    address constant WETH = 0x82aF49447D8a07e3bd95BD0d56f35241523fBab1;
    address constant USDC = 0xaf88d065e77c8cC2239327C5EDb3A432268e5831;
    address constant SWAP_ROUTER_02 = 0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45;
    address constant BALANCER_VAULT = 0xBA12222222228d8Ba445958a75a0704d566BF2C8;

    FlashArb internal arb;
    address internal attacker = makeAddr("attacker");

    function setUp() public {
        string memory rpcUrl = vm.envString("ARBITRUM_RPC_URL");
        vm.createSelectFork(rpcUrl);

        arb = new FlashArb(BALANCER_VAULT, SWAP_ROUTER_02, WETH, USDC);
    }

    function testNonOwnerCannotExecute() public {
        vm.prank(attacker);
        vm.expectRevert();
        arb.execute(1 ether, 500, 3000, 0, 0.002 ether);
    }

    function testReceiveFlashLoanRevertsForNonVault() public {
        IERC20[] memory tokens = new IERC20[](1);
        tokens[0] = IERC20(WETH);
        uint256[] memory amounts = new uint256[](1);
        amounts[0] = 1 ether;
        uint256[] memory fees = new uint256[](1);
        fees[0] = 0;

        vm.prank(attacker);
        vm.expectRevert(FlashArb.NotVault.selector);
        arb.receiveFlashLoan(tokens, amounts, fees, "");
    }

    function testUnprofitableRouteReverts() public {
        // Under normal market conditions, round-trip WETH -> USDC -> WETH loses fees.
        // Requiring a positive minProfit guarantees revert rather than principal loss.
        vm.expectRevert();
        arb.execute(1 ether, 500, 3000, 0, 0.05 ether);
    }

    function testOnlyOwnerCanWithdraw() public {
        uint256 amount = 0.25 ether;
        deal(WETH, address(arb), amount);

        vm.prank(attacker);
        vm.expectRevert();
        arb.withdraw(WETH, attacker, amount);

        uint256 beforeBal = IERC20(WETH).balanceOf(address(this));
        arb.withdraw(WETH, address(this), amount);
        assertEq(IERC20(WETH).balanceOf(address(this)) - beforeBal, amount);
    }
}`;

export const FOUNDRY_DEPLOY_STEPS = `# 1. Initialize project and install OpenZeppelin v5 + forge-std
forge init arb-lab-contract
cd arb-lab-contract
forge install OpenZeppelin/openzeppelin-contracts@v5.0.2

# 2. Save FlashArb.sol to src/FlashArb.sol and FlashArbForkTest.t.sol to test/

# 3. Verify locally on an Anvil fork BEFORE touching mainnet
export ARBITRUM_RPC_URL="https://arb1.arbitrum.io/rpc"
forge test --fork-url "$ARBITRUM_RPC_URL" -vv

# Optional: spin up a persistent local fork for interactive dry-runs
anvil --fork-url "$ARBITRUM_RPC_URL" --chain-id 42161

# 4. Deploy ONLY to a local Anvil fork first (use a disposable Anvil account)
forge create src/FlashArb.sol:FlashArb \\
  --rpc-url http://127.0.0.1:8545 \\
  --constructor-args \\
    0xBA12222222228d8Ba445958a75a0704d566BF2C8 \\
    0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45 \\
    0x82aF49447D8a07e3bd95BD0d56f35241523fBab1 \\
    0xaf88d065e77c8cC2239327C5EDb3A432268e5831`;

export const REMIX_DEPLOY_STEPS = `1. Open Remix IDE (remix.ethereum.org) in a clean browser profile.
2. Create FlashArb.sol and paste the contract code.
3. Ensure Solidity compiler version is 0.8.20+ with OpenZeppelin v5 imports enabled.
4. Double-check every constructor address against official docs & Arbiscan:
   - vault_  : 0xBA12222222228d8Ba445958a75a0704d566BF2C8 (Balancer Vault)
   - router_ : 0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45 (Uniswap V3 SwapRouter02)
   - weth_   : 0x82aF49447D8a07e3bd95BD0d56f35241523fBab1 (WETH)
   - usdc_   : 0xaf88d065e77c8cC2239327C5EDb3A432268e5831 (Native USDC)
5. Test on a local Anvil fork via Custom External HTTP Provider (http://127.0.0.1:8545) first.
6. Never paste a mainnet private key or seed phrase into a web app or untrusted plugin.`;
