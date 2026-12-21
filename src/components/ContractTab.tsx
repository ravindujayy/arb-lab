import { useState } from 'react';
import { AlertTriangle, Check, Copy } from 'lucide-react';
import {
  FOUNDRY_DEPLOY_STEPS,
  FOUNDRY_FORK_TEST,
  REMIX_DEPLOY_STEPS,
  SOLIDITY_FLASH_ARB,
} from '../constants';

interface CodeBlockProps {
  id: string;
  title: string;
  subtitle: string;
  code: string;
}

function CodeBlock({ id, title, subtitle, code }: CodeBlockProps) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard may be blocked in restricted iframes
    }
  };

  return (
    <div className="bg-[#0b1222] border border-slate-800/80 rounded-xl overflow-hidden">
      <div className="px-4 py-3 border-b border-slate-800/80 flex items-center justify-between gap-4">
        <div>
          <h3 className="text-xs font-semibold text-slate-100">{title}</h3>
          <p className="text-[11px] text-slate-500 mt-0.5">{subtitle}</p>
        </div>
        <button
          type="button"
          onClick={handleCopy}
          aria-label={`Copy ${title}`}
          id={`copy-${id}`}
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] font-medium text-slate-200 bg-[#141f35] border border-slate-700 hover:bg-[#1a2844] rounded-md transition-colors whitespace-nowrap shrink-0"
        >
          {copied ? (
            <>
              <Check className="w-3.5 h-3.5 text-emerald-400" aria-hidden="true" />
              Copied
            </>
          ) : (
            <>
              <Copy className="w-3.5 h-3.5" aria-hidden="true" />
              Copy
            </>
          )}
        </button>
      </div>
      <div className="bg-[#070b15] text-slate-200 overflow-x-auto max-h-[420px] overflow-y-auto thin-scrollbar">
        <pre className="p-4 text-[11px] leading-relaxed font-mono select-all">
          <code>{code}</code>
        </pre>
      </div>
    </div>
  );
}

export function ContractTab() {
  return (
    <div className="space-y-4">
      <div className="bg-amber-500/10 border border-amber-500/25 rounded-xl px-4 py-3 flex items-start gap-2.5 text-xs text-amber-200">
        <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
        <p>
          <strong>Unaudited read-only reference code.</strong> Always run Foundry fork tests and
          perform independent security review before considering any deployment.
        </p>
      </div>

      <CodeBlock
        id="flash-arb"
        title="FlashArb.sol"
        subtitle="Reference Balancer Vault atomic flash-loan contract (read-only)"
        code={SOLIDITY_FLASH_ARB}
      />
      <CodeBlock
        id="fork-test"
        title="FlashArbForkTest.t.sol"
        subtitle="Foundry fork verification suite"
        code={FOUNDRY_FORK_TEST}
      />
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <CodeBlock
          id="foundry-steps"
          title="Foundry & Anvil Steps"
          subtitle="Local fork workflow"
          code={FOUNDRY_DEPLOY_STEPS}
        />
        <CodeBlock
          id="remix-steps"
          title="Remix Checklist"
          subtitle="Alternative IDE checklist"
          code={REMIX_DEPLOY_STEPS}
        />
      </div>
    </div>
  );
}
