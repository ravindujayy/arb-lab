// SPDX-License-Identifier: MIT
pragma solidity >=0.8.20 <0.10.0;

/// @notice SHADOW SIMULATION ONLY — NEVER DEPLOY TO ARBITRUM MAINNET.
/// @dev Injected strictly via eth_call / eth_estimateGas stateOverride on an isolated
///      block-pinned Arbitrum One fork context to simulate complete atomic Balancer V2
///      flash-loan arbitrage transactions (flashLoan -> Swap 1 -> Swap 2 -> repay).

interface IERC20Minimal {
    function balanceOf(address account) external view returns (uint256);
    function approve(address spender, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
}

interface IBalancerVault {
    function flashLoan(
        address recipient,
        IERC20Minimal[] memory tokens,
        uint256[] memory amounts,
        bytes memory userData
    ) external;
}

/// @notice Uniswap V3 SwapRouter02 (no deadline field)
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

/// @notice SushiSwap V3 SwapRouter (includes deadline field)
interface IV3SwapRouterWithDeadline {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 deadline;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params)
        external
        payable
        returns (uint256 amountOut);
}

/// @notice Camelot V3 (Algebra V2) SwapRouter (no fee field, includes deadline)
interface IAlgebraSwapRouter {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        address recipient;
        uint256 deadline;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 limitSqrtPrice;
    }

    function exactInputSingle(ExactInputSingleParams calldata params)
        external
        payable
        returns (uint256 amountOut);
}

contract FlashArbShadow {
    address constant BALANCER_VAULT = 0xBA12222222228d8Ba445958a75a0704d566BF2C8;
    address constant WETH = 0x82aF49447D8a07e3bd95BD0d56f35241523fBab1;
    address constant USDC = 0xaf88d065e77c8cC2239327C5EDb3A432268e5831;

    uint8 constant ROUTER_UNIV3_02 = 0;
    uint8 constant ROUTER_V3_DEADLINE = 1;
    uint8 constant ROUTER_ALGEBRA_V3 = 2;

    struct SimParams {
        uint256 loanAmount;
        address router1;
        uint8 routerType1;
        uint24 fee1;
        uint256 minUsdcOut;
        address router2;
        uint8 routerType2;
        uint24 fee2;
        uint256 minWethOut;
        uint256 minProfit;
        bool enforceStrictProfit;
    }

    struct SimResult {
        uint256 borrowedWeth;
        uint256 flashLoanFee;
        uint256 preWethBalance;
        uint256 leg1UsdcOut;
        uint256 leg2WethOut;
        uint256 finalWethBalance;
        uint256 repayAmount;
        int256 netWethDelta;
        uint256 postRepayWethBalance;
    }

    error NotVault();
    error NotActive();
    error ZeroLoan();
    error UnsupportedRouterType(uint8 routerType);
    error FlashLoanFailed(bytes reason);
    error Swap1Failed(bytes reason);
    error Swap2Failed(bytes reason);
    error InsufficientRepayment(uint256 wethReceived, uint256 repayAmount);
    error BelowMinProfit(int256 netWethDelta, int256 minProfit);
    error InsufficientBalanceForVaultRepay(uint256 available, uint256 required);

    bool private _active;
    SimResult private _lastResult;

    function simulate(SimParams calldata params) external returns (SimResult memory) {
        if (params.loanAmount == 0) revert ZeroLoan();

        uint256 preWeth = IERC20Minimal(WETH).balanceOf(address(this));
        _lastResult = SimResult({
            borrowedWeth: params.loanAmount,
            flashLoanFee: 0,
            preWethBalance: preWeth,
            leg1UsdcOut: 0,
            leg2WethOut: 0,
            finalWethBalance: 0,
            repayAmount: 0,
            netWethDelta: 0,
            postRepayWethBalance: 0
        });

        IERC20Minimal[] memory tokens = new IERC20Minimal[](1);
        tokens[0] = IERC20Minimal(WETH);
        uint256[] memory amounts = new uint256[](1);
        amounts[0] = params.loanAmount;

        bytes memory userData = abi.encode(params);

        _active = true;
        try IBalancerVault(BALANCER_VAULT).flashLoan(address(this), tokens, amounts, userData) {
            _active = false;
        } catch (bytes memory reason) {
            _active = false;
            // Bubbles custom errors from receiveFlashLoan unchanged when present; wraps raw vault errors
            if (reason.length >= 4) {
                assembly {
                    revert(add(reason, 32), mload(reason))
                }
            }
            revert FlashLoanFailed(reason);
        }

        _lastResult.postRepayWethBalance = IERC20Minimal(WETH).balanceOf(address(this));
        return _lastResult;
    }

    function receiveFlashLoan(
        IERC20Minimal[] memory tokens,
        uint256[] memory amounts,
        uint256[] memory feeAmounts,
        bytes memory userData
    ) external {
        if (msg.sender != BALANCER_VAULT) revert NotVault();
        if (!_active) revert NotActive();

        SimParams memory params = abi.decode(userData, (SimParams));
        uint256 loanAmount = amounts[0];
        uint256 flashFee = feeAmounts[0];
        uint256 repayAmount = loanAmount + flashFee;

        // Swap 1: WETH -> USDC
        uint256 preUsdc = IERC20Minimal(USDC).balanceOf(address(this));
        _safeApprove(WETH, params.router1, loanAmount);
        uint256 leg1Reported = _execSwap(
            params.router1,
            params.routerType1,
            WETH,
            USDC,
            params.fee1,
            loanAmount,
            params.minUsdcOut,
            true
        );
        _safeApprove(WETH, params.router1, 0);
        uint256 usdcReceived = IERC20Minimal(USDC).balanceOf(address(this)) - preUsdc;
        if (leg1Reported > usdcReceived) {
            // Use actual ERC20 balance delta received by this contract
            leg1Reported = usdcReceived;
        }

        // Swap 2: USDC -> WETH
        uint256 preSwap2Weth = IERC20Minimal(WETH).balanceOf(address(this));
        _safeApprove(USDC, params.router2, usdcReceived);
        _execSwap(
            params.router2,
            params.routerType2,
            USDC,
            WETH,
            params.fee2,
            usdcReceived,
            params.minWethOut,
            false
        );
        _safeApprove(USDC, params.router2, 0);

        uint256 postSwap2Weth = IERC20Minimal(WETH).balanceOf(address(this));
        uint256 wethReceived = postSwap2Weth - preSwap2Weth;
        // Total WETH available before repaying vault (equals preWeth + wethReceived)
        uint256 finalWethBalance = postSwap2Weth;
        int256 netWethDelta = int256(wethReceived) - int256(repayAmount);

        _lastResult.flashLoanFee = flashFee;
        _lastResult.leg1UsdcOut = usdcReceived;
        _lastResult.leg2WethOut = wethReceived;
        _lastResult.finalWethBalance = finalWethBalance;
        _lastResult.repayAmount = repayAmount;
        _lastResult.netWethDelta = netWethDelta;

        // Verify strict solvency (no buffer allowed when enforceStrictProfit is true)
        if (params.enforceStrictProfit) {
            if (wethReceived < repayAmount) {
                revert InsufficientRepayment(wethReceived, repayAmount);
            }
            if (params.minProfit > 0 && netWethDelta < int256(params.minProfit)) {
                revert BelowMinProfit(netWethDelta, int256(params.minProfit));
            }
        }

        // Ensure real Balancer Vault repayment transfer can execute
        if (postSwap2Weth < repayAmount) {
            revert InsufficientBalanceForVaultRepay(postSwap2Weth, repayAmount);
        }

        require(tokens[0].transfer(BALANCER_VAULT, repayAmount), "Repay transfer failed");
    }

    function _safeApprove(address token, address spender, uint256 amount) private {
        IERC20Minimal(token).approve(spender, 0);
        if (amount > 0) {
            require(IERC20Minimal(token).approve(spender, amount), "Approve failed");
        }
    }

    function _execSwap(
        address router,
        uint8 routerType,
        address tokenIn,
        address tokenOut,
        uint24 fee,
        uint256 amountIn,
        uint256 amountOutMin,
        bool isLeg1
    ) private returns (uint256) {
        if (routerType == ROUTER_UNIV3_02) {
            try
                ISwapRouter02(router).exactInputSingle(
                    ISwapRouter02.ExactInputSingleParams({
                        tokenIn: tokenIn,
                        tokenOut: tokenOut,
                        fee: fee,
                        recipient: address(this),
                        amountIn: amountIn,
                        amountOutMinimum: amountOutMin,
                        sqrtPriceLimitX96: 0
                    })
                )
            returns (uint256 out) {
                return out;
            } catch (bytes memory reason) {
                if (isLeg1) revert Swap1Failed(reason);
                revert Swap2Failed(reason);
            }
        }

        if (routerType == ROUTER_V3_DEADLINE) {
            try
                IV3SwapRouterWithDeadline(router).exactInputSingle(
                    IV3SwapRouterWithDeadline.ExactInputSingleParams({
                        tokenIn: tokenIn,
                        tokenOut: tokenOut,
                        fee: fee,
                        recipient: address(this),
                        deadline: block.timestamp + 600,
                        amountIn: amountIn,
                        amountOutMinimum: amountOutMin,
                        sqrtPriceLimitX96: 0
                    })
                )
            returns (uint256 out) {
                return out;
            } catch (bytes memory reason) {
                if (isLeg1) revert Swap1Failed(reason);
                revert Swap2Failed(reason);
            }
        }

        if (routerType == ROUTER_ALGEBRA_V3) {
            try
                IAlgebraSwapRouter(router).exactInputSingle(
                    IAlgebraSwapRouter.ExactInputSingleParams({
                        tokenIn: tokenIn,
                        tokenOut: tokenOut,
                        recipient: address(this),
                        deadline: block.timestamp + 600,
                        amountIn: amountIn,
                        amountOutMinimum: amountOutMin,
                        limitSqrtPrice: 0
                    })
                )
            returns (uint256 out) {
                return out;
            } catch (bytes memory reason) {
                if (isLeg1) revert Swap1Failed(reason);
                revert Swap2Failed(reason);
            }
        }

        revert UnsupportedRouterType(routerType);
    }
}
