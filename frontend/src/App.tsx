import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { BrowserWallet } from "@meshsdk/core";
import {
  applyRevoke,
  authorizedKeyHashForRole,
  closeVault,
  createProvider,
  createVault,
  enableWallet,
  getWallets,
  hydrateVault,
  payFromVault,
  probeRejectedPayment,
  proposeRevoke,
  publicVaultSnapshot,
  resumeVault,
  resumeVaultFunding,
  txExplorerUrl,
  updateRecipients,
  walletBalanceAda,
  walletIdentity,
  type ProviderConfig,
  type PublicTx,
  type VaultDefinition,
  type VaultRuntime,
  type WalletIdentity,
} from "./chain";
import "./styles.css";

const STORAGE_KEY = "agentvault.preprod.vault-definition";
const defaultDemeterEndpoint = "https://cardano-preprod.blockfrost-m1.dmtr.host/api/v0/";

function readDefinition(): VaultDefinition | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) as VaultDefinition : null;
  } catch {
    return null;
  }
}

function isMissingCachedVault(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("is not available from the provider")
    || message.includes("No live authenticated Settings UTxO found")
    || message.includes("No live Vault UTxO found");
}

function roleName(role: "owner" | "agent"): string {
  return role === "owner" ? "Owner" : "Agent";
}

function roleMismatchMessage(role: "owner" | "agent"): string {
  const label = roleName(role);
  return `Active CIP-30 wallet is not authorized as ${label}. Select the ${label} account in Eternl, then use Disconnect / Switch wallet to reconnect.`;
}

function formatAda(value: number): string {
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(value);
}

function formatUtc(timestamp: number): string {
  return `${new Intl.DateTimeFormat("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "UTC",
  }).format(new Date(timestamp))} UTC`;
}

function shorten(value: string, start = 8, end = 6): string {
  if (value.length <= start + end + 1) return value;
  return `${value.slice(0, start)}…${value.slice(-end)}`;
}

function Icon({ name }: { name: "shield" | "wallet" | "arrow" | "check" | "alert" | "copy" | "refresh" | "external" }) {
  const paths: Record<string, string> = {
    shield: "M12 3 4.5 6v5.4c0 4.8 3.2 8.1 7.5 9.6 4.3-1.5 7.5-4.8 7.5-9.6V6L12 3Z",
    wallet: "M4 6.5h14a2 2 0 0 1 2 2v8.5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6.5m1 0V5a2 2 0 0 1 2-2h10M16 13h4",
    arrow: "M5 12h13m-5-5 5 5-5 5",
    check: "m5 12 4 4L19 6",
    alert: "M12 4 3.5 19h17L12 4Zm0 5.5v4m0 3h.01",
    copy: "M8 8V5a2 2 0 0 1 2-2h7l3 3v9a2 2 0 0 1-2 2h-2M5 8h7l3 3v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2Z",
    refresh: "M20 11a8 8 0 0 0-14.7-4L3 9m0 0V4m0 5h5M4 13a8 8 0 0 0 14.7 4L21 15m0 0v5m0-5h-5",
    external: "M14 4h6v6m-1-5-8 8M18 13v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h5",
  };
  return <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d={paths[name]} /></svg>;
}

function StatusPill({ tone, children }: { tone: "green" | "amber" | "red" | "neutral"; children: ReactNode }) {
  return <span className={`status-pill status-${tone}`}><span className="status-dot" />{children}</span>;
}

function AddressRow({ label, value }: { label: string; value?: string }) {
  if (!value) return null;
  return <div className="address-row"><span>{label}</span><code title={value}>{shorten(value, 13, 10)}</code><button className="icon-button" title={`Copy ${label}`} aria-label={`Copy ${label}`} onClick={() => void navigator.clipboard?.writeText(value)}><Icon name="copy" /></button></div>;
}

function ActivityItem({ tx }: { tx: PublicTx }) {
  const rejected = tx.status === "rejected";
  const revoked = !rejected && /revok/i.test(tx.label);
  return <li className={`activity-item ${rejected ? "activity-rejected" : revoked ? "activity-revoked" : ""}`}>
    <span className="activity-mark"><Icon name={rejected ? "alert" : revoked ? "shield" : "check"} /></span>
    <div className="activity-copy"><strong>{tx.label}</strong><span>{rejected ? tx.reason ?? "Provider evaluation rejected this transaction" : `${shorten(tx.hash)} · confirmed on Preprod`}</span></div>
    {rejected ? <span className="activity-state">Rejected</span> : revoked ? <span className="activity-state activity-state-revoked">Revoked</span> : tx.hash !== "not-submitted" ? <a className="activity-link" href={txExplorerUrl(tx.hash)} target="_blank" rel="noreferrer" aria-label={`Open ${tx.label} in Cardanoscan`}><Icon name="external" /></a> : null}
  </li>;
}

function PolicyStep({ number, title, detail, status }: { number: string; title: string; detail: string; status: "ready" | "pending" | "blocked" }) {
  return <div className={`policy-step policy-step-${status}`}>
    <span className="policy-step-number">{number}</span>
    <div className="policy-step-copy"><strong>{title}</strong><span>{detail}</span></div>
    <span className="policy-step-icon"><Icon name={status === "ready" ? "check" : status === "blocked" ? "alert" : "shield"} /></span>
  </div>;
}

function BalanceCard({ tone, label, value, unit = "tADA", detail, icon }: { tone: "vault" | "budget" | "wallet"; label: string; value: string; unit?: string; detail: string; icon: "shield" | "wallet" }) {
  return <article className={`balance-card balance-card-${tone}`}>
    <div className="balance-card-top"><span className="balance-label">{label}</span><span className="balance-icon"><Icon name={icon} /></span></div>
    <div className="balance-value">{value}<small>{unit}</small></div>
    <p>{detail}</p>
  </article>;
}

export default function App() {
  const [providerConfig, setProviderConfig] = useState<ProviderConfig>({ mode: "demeter", endpoint: defaultDemeterEndpoint, projectId: "" });
  const [provider, setProvider] = useState<ReturnType<typeof createProvider> | null>(null);
  const [wallets, setWallets] = useState<Array<{ name: string; version: string; icon: string }>>([]);
  const [wallet, setWallet] = useState<BrowserWallet | null>(null);
  const [walletName, setWalletName] = useState("");
  const [activeWalletIdentity, setActiveWalletIdentity] = useState<WalletIdentity | null>(null);
  const [role, setRole] = useState<"owner" | "agent">("owner");
  const [definition, setDefinition] = useState<VaultDefinition | null>(() => readDefinition());
  const [runtime, setRuntime] = useState<VaultRuntime | null>(null);
  const [snapshot, setSnapshot] = useState<ReturnType<typeof publicVaultSnapshot> | null>(null);
  const [balance, setBalance] = useState<number | null>(null);
  const [activity, setActivity] = useState<PublicTx[]>([]);
  const [notice, setNotice] = useState<{ tone: "green" | "amber" | "red"; text: string } | null>(null);
  const [busy, setBusy] = useState("");
  const [configOpen, setConfigOpen] = useState(false);
  const [agentKeyHash, setAgentKeyHash] = useState("");
  const [perTransactionAda, setPerTransactionAda] = useState("3");
  const [periodBudgetAda, setPeriodBudgetAda] = useState("3");
  const [budgetIntervalMinutes, setBudgetIntervalMinutes] = useState("1");
  const [fundingAda, setFundingAda] = useState("20");
  const [recipientsText, setRecipientsText] = useState("");
  const [settingsTxHash, setSettingsTxHash] = useState("");
  const [mintTxHash, setMintTxHash] = useState("");
  const [paymentAda, setPaymentAda] = useState("1");
  const [recipient, setRecipient] = useState("");

  useEffect(() => { void getWallets().then(setWallets).catch(() => setWallets([])); }, []);

  useEffect(() => {
    if (!configOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === "Escape") setConfigOpen(false); };
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    window.addEventListener("keydown", closeOnEscape);
    return () => { document.body.style.overflow = previousOverflow; window.removeEventListener("keydown", closeOnEscape); };
  }, [configOpen]);

  const syncWalletBalance = async (activeWallet: BrowserWallet) => {
    try {
      setBalance(await walletBalanceAda(activeWallet));
    } catch {
      // A confirmed transaction must not be reported as failed if the wallet
      // extension is still synchronizing its balance view.
    }
  };

  const run = async <T,>(label: string, action: () => Promise<T>): Promise<T | undefined> => {
    setBusy(label); setNotice(null);
    try {
      const result = await action();
      const message = label === "Provider connection"
        ? "Preprod provider connected."
        : label === "Wallet connection"
          ? "CIP-30 wallet connected. Verify the active identity below."
          : label === "Refresh"
            ? "Dashboard refreshed from Preprod."
            : label === "Policy rejection probe"
              ? "Policy check rejected before submission. No transaction was created."
              : `${label} completed. Verify the transaction link below.`;
      setNotice({ tone: "green", text: message });
      return result;
    }
    catch (error) { setNotice({ tone: "red", text: error instanceof Error ? error.message : String(error) }); return undefined; }
    finally { setBusy(""); }
  };

  const connectProvider = () => run("Provider connection", async () => {
    const next = createProvider(providerConfig); await next.fetchLatestBlock(); setProvider(next); return next;
  });

  const connectWallet = (name: string) => run("Wallet connection", async () => {
    setWallet(null);
    setWalletName("");
    setActiveWalletIdentity(null);
    setBalance(null);
    setRuntime(null);
    setSnapshot(null);
    const next = await enableWallet(name);
    const nextBalance = await walletBalanceAda(next);
    const nextIdentity = await walletIdentity(next);
    setWallet(next);
    setWalletName(name);
    setActiveWalletIdentity(nextIdentity);
    setBalance(nextBalance);
    const hadDefinition = Boolean(definition);
    let nextRuntime: VaultRuntime | null = null;
    let cacheCleared = false;
    if (definition && provider) {
      try {
        nextRuntime = await hydrateVault(next, provider, definition);
        setRuntime(nextRuntime);
        setSnapshot(publicVaultSnapshot(nextRuntime));
      } catch (error) {
        if (!isMissingCachedVault(error)) throw error;
        localStorage.removeItem(STORAGE_KEY);
        setDefinition(null);
        cacheCleared = true;
      }
    }
    return { wallet: next, identity: nextIdentity, runtime: nextRuntime, hadDefinition, cacheCleared };
  }).then((result) => {
    if (!result) return undefined;
    if (result.hadDefinition && !result.cacheCleared) {
      const expected = authorizedKeyHashForRole(definition, role);
      if (!result.runtime || !expected || result.identity.paymentKeyHash !== expected) {
        setNotice({ tone: "amber", text: roleMismatchMessage(role) });
      }
    }
    return result.wallet;
  });

  const refresh = () => run("Refresh", async () => {
    if (!wallet || !provider) throw new Error("Connect a Preprod provider and a CIP-30 wallet first");
    setActiveWalletIdentity(await walletIdentity(wallet));
    setBalance(await walletBalanceAda(wallet));
    if (definition) {
      const nextRuntime = await hydrateVault(wallet, provider, definition); setRuntime(nextRuntime); setSnapshot(publicVaultSnapshot(nextRuntime));
    }
  });

  const expectedKeyHash = authorizedKeyHashForRole(definition, role);
  const roleIdentityMatches = Boolean(
    runtime && activeWalletIdentity && expectedKeyHash && activeWalletIdentity.paymentKeyHash === expectedKeyHash,
  );
  const selectedDefinition = runtime?.definition ?? definition;
  const ownerKeyHash = selectedDefinition ? authorizedKeyHashForRole(selectedDefinition, "owner") : null;
  const selectedAgentKeyHash = selectedDefinition?.agentKeyHash.toLowerCase() ?? null;
  const agentAuthorizationActive = Boolean(
    runtime && selectedAgentKeyHash && runtime.settingsCurrentKeyHash === selectedAgentKeyHash,
  );
  const revocationPending = Boolean(runtime && agentAuthorizationActive && runtime.settingsNextApply !== null);
  const revocationReadyAt = revocationPending ? runtime?.settingsNextApply ?? null : null;
  const revocationCanApply = Boolean(revocationReadyAt !== null && Date.now() >= revocationReadyAt);
  const agentAuthorizationRevoked = Boolean(
    runtime && ownerKeyHash && runtime.settingsCurrentKeyHash === ownerKeyHash && !revocationPending,
  );
  const authorizationState = !runtime
    ? "Authorization unavailable"
    : revocationPending
      ? "Revocation pending"
      : agentAuthorizationActive
        ? "Agent authorized"
        : agentAuthorizationRevoked
          ? "Agent revoked"
          : "Authorization mismatch";
  const authorizationDetail = !runtime
    ? "Load a Vault to read the authenticated Settings datum."
    : revocationPending && revocationReadyAt !== null
      ? revocationCanApply
        ? `Proposal confirmed · Apply revocation is available now.`
        : `Proposal confirmed · Apply after ${formatUtc(revocationReadyAt)}.`
      : agentAuthorizationActive
        ? "The authenticated Settings UTxO authorizes the configured Agent."
        : agentAuthorizationRevoked
          ? "The authenticated Settings UTxO authorizes Owner; Agent payments are disabled."
          : "The authenticated Settings UTxO does not match the selected Vault definition.";
  const identityStatus = !wallet
    ? "No CIP-30 identity connected"
    : !definition
      ? role === "owner"
        ? "Owner candidate: identity binds when Vault is created"
        : "Agent identity unavailable until Vault is created"
    : !runtime
      ? "Vault authorization state is unavailable"
      : role === "agent"
        ? roleIdentityMatches
          ? revocationPending
            ? "Agent identity verified · revocation pending"
            : agentAuthorizationActive
              ? "Agent identity verified · authorization active"
              : "Agent identity verified · authorization revoked"
          : roleMismatchMessage(role)
        : roleIdentityMatches
          ? "Owner identity verified · admin authorization active"
          : roleMismatchMessage(role);

  const handleRoleChange = (nextRole: "owner" | "agent") => {
    setRole(nextRole);
    if (!wallet) return;
    const expected = authorizedKeyHashForRole(definition, nextRole);
    if (definition && (!runtime || !activeWalletIdentity || !expected || activeWalletIdentity.paymentKeyHash !== expected)) {
      setNotice({ tone: "amber", text: roleMismatchMessage(nextRole) });
      return;
    }
    if (nextRole === "agent" && definition && runtime && !agentAuthorizationActive) {
      setNotice({ tone: "amber", text: "Agent identity matches the configured key, but Settings revocation is already applied. Agent payments are disabled." });
      return;
    }
    if (!definition && nextRole === "agent") {
      setNotice({ tone: "amber", text: "Create the Vault as Owner first, then select the Agent account in Eternl and reconnect." });
      return;
    }
    setNotice(null);
  };

  const disconnectWallet = () => {
    setWallet(null);
    setWalletName("");
    setActiveWalletIdentity(null);
    setBalance(null);
    setRuntime(null);
    setSnapshot(null);
    setNotice({ tone: "amber", text: "Wallet disconnected. Choose Switch wallet to reconnect a CIP-30 account." });
  };

  const requireRoleIdentity = (requiredRole: "owner" | "agent") => {
    if (!wallet || !activeWalletIdentity) throw new Error("Connect a CIP-30 wallet first");
    const requiredHash = authorizedKeyHashForRole(definition, requiredRole);
    const matches = requiredRole === "owner" && !definition
      ? true
      : Boolean(requiredHash && activeWalletIdentity.paymentKeyHash === requiredHash);
    if (!matches) throw new Error(`Active wallet identity does not match the authorized ${requiredRole} role`);
  };

  const ownerAddress = definition?.ownerAddress;
  const activeLabel = role === "owner" ? "Owner controls" : "Agent execution";
  const canCreateOwner = Boolean(wallet && provider && role === "owner" && !definition && activeWalletIdentity);
  const canOwner = Boolean(wallet && provider && role === "owner" && (roleIdentityMatches || canCreateOwner));
  const canAgentIdentity = Boolean(wallet && provider && role === "agent" && runtime && roleIdentityMatches);
  const canAgentExecution = Boolean(canAgentIdentity && agentAuthorizationActive);
  const recipientOptions = useMemo(() => runtime?.definition.recipients ?? recipientsText.split(/\s+/).filter(Boolean), [runtime, recipientsText]);
  const setupStage = !provider || !wallet ? 1 : !definition || !runtime ? 2 : role === "agent" ? 4 : 3;
  const setupLabel = setupStage === 1 ? "Connect Owner" : setupStage === 2 ? "Create Smart Vault" : setupStage === 3 ? "Switch to Agent" : "Ready to execute";
  const identityTone = !wallet
    ? "neutral"
    : roleIdentityMatches && (role !== "agent" || (agentAuthorizationActive && !revocationPending))
      ? "green"
      : "amber";
  const authorizationTone = !runtime || authorizationState === "Authorization mismatch"
    ? "amber"
    : revocationPending
      ? "amber"
      : agentAuthorizationRevoked
        ? "red"
        : "green";
  const agentPolicyDetail = !runtime
    ? "Cryptographic identity required"
    : revocationPending && revocationReadyAt !== null
      ? revocationCanApply
        ? "Revocation pending · Apply is available"
        : `Revocation pending · Apply after ${formatUtc(revocationReadyAt)}`
      : !agentAuthorizationActive
        ? "Agent revoked; execution is disabled"
        : roleIdentityMatches && role === "agent"
          ? "Active Agent identity matches"
          : "Switch to the authorized Agent wallet";
  const agentPolicyStatus = !runtime
    ? "pending"
    : agentAuthorizationActive && roleIdentityMatches && role === "agent"
      ? "ready"
      : "blocked";
  const applyRevocationDetail = revocationPending && revocationReadyAt !== null
    ? revocationCanApply
      ? "Apply the confirmed Settings proposal"
      : `Available after ${formatUtc(revocationReadyAt)}`
    : agentAuthorizationRevoked
      ? "Already applied · Agent payments disabled"
      : "Requires a confirmed revocation proposal";

  const create = () => run("Vault creation", async () => {
    if (!wallet || !provider || role !== "owner") throw new Error("Switch to Owner mode and connect a wallet");
    requireRoleIdentity("owner");
    const input = {
      agentKeyHash: agentKeyHash.trim(), perTransactionAda: Number(perTransactionAda), periodBudgetAda: Number(periodBudgetAda),
      budgetIntervalMinutes: Number(budgetIntervalMinutes), recipients: recipientsText.split(/\s+/).filter(Boolean), fundingAda: Number(fundingAda),
    };
    const result = mintTxHash.trim()
      ? await resumeVaultFunding(wallet, provider, { ...input, settingsTxHash: settingsTxHash.trim(), mintTxHash: mintTxHash.trim() })
      : settingsTxHash.trim()
        ? await resumeVault(wallet, provider, { ...input, settingsTxHash: settingsTxHash.trim() })
      : await createVault(wallet, provider, input);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(result.definition)); setDefinition(result.definition); setActivity((items) => [...result.transactions, ...items]);
    const nextRuntime = await hydrateVault(wallet, provider, result.definition); setRuntime(nextRuntime); setSnapshot(publicVaultSnapshot(nextRuntime)); await syncWalletBalance(wallet); return result;
  });

  const pay = () => run("Authorized payment", async () => {
    if (!wallet || !provider || !runtime || role !== "agent") throw new Error("Switch to Agent mode and connect the delegated wallet");
    requireRoleIdentity("agent");
    const target = recipient || runtime.definition.recipients[0];
    const tx = await payFromVault(wallet, provider, runtime, Number(paymentAda), target);
    const nextRuntime = await hydrateVault(wallet, provider, runtime.definition);
    setRuntime(nextRuntime);
    setSnapshot(publicVaultSnapshot(nextRuntime));
    await syncWalletBalance(wallet);
    setActivity((items) => [tx, ...items]);
    return tx;
  });

  const probe = () => run("Policy rejection probe", async () => {
    if (!wallet || !provider || !runtime || role !== "agent") throw new Error("Connect the delegated Agent wallet to run an on-chain rejection probe");
    requireRoleIdentity("agent");
    const tx = await probeRejectedPayment(wallet, provider, runtime, 15); setActivity((items) => [tx, ...items]); return tx;
  });

  const revokeProposal = () => run("Revocation proposal", async () => {
    if (!wallet || !provider || !runtime || !canOwner) throw new Error("Owner wallet is required");
    requireRoleIdentity("owner");
    const tx = await proposeRevoke(wallet, provider, runtime);
    const nextRuntime = await hydrateVault(wallet, provider, runtime.definition);
    setRuntime(nextRuntime);
    setSnapshot(publicVaultSnapshot(nextRuntime));
    await syncWalletBalance(wallet);
    setActivity((items) => [tx, ...items]);
    return tx;
  });

  const revokeApply = () => run("Revocation apply", async () => {
    if (!wallet || !provider || !runtime || !canOwner) throw new Error("Owner wallet is required");
    requireRoleIdentity("owner");
    const tx = await applyRevoke(wallet, provider, runtime);
    const nextRuntime = await hydrateVault(wallet, provider, runtime.definition);
    setRuntime(nextRuntime);
    setSnapshot(publicVaultSnapshot(nextRuntime));
    await syncWalletBalance(wallet);
    setActivity((items) => [tx, ...items]);
    return tx;
  });

  const updateList = () => run("Recipient policy update", async () => {
    if (!wallet || !provider || !runtime || !canOwner) throw new Error("Owner wallet is required");
    requireRoleIdentity("owner");
    const next = recipientsText.split(/\s+/).filter(Boolean); const tx = await updateRecipients(wallet, provider, runtime, next); await syncWalletBalance(wallet); setActivity((items) => [tx, ...items]); return tx;
  });

  const close = () => run("Vault recovery", async () => {
    if (!wallet || !provider || !runtime || !canOwner) throw new Error("Owner wallet is required");
    requireRoleIdentity("owner");
    const tx = await closeVault(wallet, provider, runtime); await syncWalletBalance(wallet); setActivity((items) => [tx, ...items]); localStorage.removeItem(STORAGE_KEY); setDefinition(null); setRuntime(null); setSnapshot(null); return tx;
  });

  return <div className="app-shell">
    <header className="topbar">
      <div className="brand"><span className="brand-mark"><Icon name="shield" /></span><span>Agent<span className="brand-accent">Vault</span></span><span className="brand-divider" /><span className="brand-context">Treasury control room</span></div>
      <div className="topbar-right"><span className="network-tag"><span className="network-pulse" />Cardano Preprod · tADA only</span><button className="refresh-button" onClick={() => void refresh()} disabled={Boolean(busy)}><Icon name="refresh" /> Refresh data</button></div>
    </header>
    <main className="workspace">
      <section className="welcome-row hero-shell"><div className="hero-copy"><p className="eyebrow">Programmable treasury for autonomous agents</p><h1>Policy before payout.</h1><p className="lede">Give an AI agent a bounded operating lane. AgentVault keeps custody with the Owner, enforces policy in the Smart Vault, and makes every decision legible on Cardano.</p></div><div className="role-dock" aria-label="Active control mode"><div className="role-dock-head"><span className="section-kicker">Current operating role</span><StatusPill tone={identityTone}>{role === "owner" ? "Owner mode" : "Agent mode"}</StatusPill></div><div className="role-switch"><button className={role === "owner" ? "active" : ""} aria-pressed={role === "owner"} onClick={() => handleRoleChange("owner")} disabled={Boolean(busy)}><strong>Owner</strong><small>Configure & recover</small></button><button className={role === "agent" ? "active" : ""} aria-pressed={role === "agent"} onClick={() => handleRoleChange("agent")} disabled={Boolean(busy)}><strong>AI Agent</strong><small>Request policy-bound spend</small></button></div><div className={`role-dock-foot ${wallet ? "" : "role-dock-muted"}`}><span className="status-dot" />{wallet ? identityStatus : "Connect a CIP-30 wallet to authenticate this role."}</div></div></section>
      {notice && <div className={`notice notice-${notice.tone}`} role="status"><Icon name={notice.tone === "green" ? "check" : notice.tone === "red" ? "alert" : "shield"} /><span>{notice.text}</span></div>}
      <section className="onboarding-panel panel" aria-labelledby="onboarding-title"><div className="onboarding-header"><div><p className="eyebrow">First run</p><h2 id="onboarding-title">From wallet to governed payout</h2><p className="panel-intro">Three checkpoints take you from ownership to an auditable agent execution.</p></div><div className="onboarding-status"><span className="section-kicker">Next checkpoint</span><strong>{setupLabel}</strong></div></div><div className="onboarding-steps"><div className={`onboarding-step ${setupStage > 1 ? "complete" : setupStage === 1 ? "current" : ""}`}><span>01</span><div><strong>Connect Owner</strong><small>Preprod provider + CIP-30 identity</small></div><Icon name={setupStage > 1 ? "check" : "wallet"} /></div><span className="onboarding-line" /><div className={`onboarding-step ${setupStage > 2 ? "complete" : setupStage === 2 ? "current" : ""}`}><span>02</span><div><strong>Create Smart Vault</strong><small>Set agent, limits, budget and allow-list</small></div><Icon name={setupStage > 2 ? "check" : "shield"} /></div><span className="onboarding-line" /><div className={`onboarding-step ${setupStage >= 4 ? "complete" : setupStage === 3 ? "current" : ""}`}><span>03</span><div><strong>Delegate execution</strong><small>Switch to Agent and request a governed payment</small></div><Icon name={setupStage >= 4 ? "check" : "arrow"} /></div></div></section>
      <details className="relationship-panel panel collapsible-panel" open={!runtime} aria-labelledby="relationship-title"><summary className="panel-heading"><div><p className="eyebrow">How AgentVault works</p><h2 id="relationship-title">Owner → Smart Vault → AI Agent</h2></div><span className="panel-note">On-chain separation of duties</span></summary><div className="relationship-flow"><div className={`flow-node flow-owner ${wallet && role === "owner" ? "flow-node-active" : ""}`}><span className="flow-node-index">01</span><span className="flow-node-icon"><Icon name="wallet" /></span><div><strong>Owner</strong><small>Holds custody and signs policy changes</small></div></div><span className="flow-arrow"><Icon name="arrow" /></span><div className={`flow-node flow-vault ${runtime ? "flow-node-active" : ""}`}><span className="flow-node-index">02</span><span className="flow-node-icon"><Icon name="shield" /></span><div><strong>Smart Vault</strong><small>{runtime ? "Enforcing the live on-chain datum" : "Not created yet · no funds are shown"}</small></div></div><span className="flow-arrow"><Icon name="arrow" /></span><div className={`flow-node flow-agent ${wallet && role === "agent" ? "flow-node-active" : ""}`}><span className="flow-node-index">03</span><span className="flow-node-icon"><Icon name="check" /></span><div><strong>AI Agent</strong><small>Can request only what policy allows</small></div></div></div></details>
      <section className="balance-grid" aria-label="Balances"><BalanceCard tone="vault" label="Smart Vault balance" value={snapshot ? formatAda(snapshot.vaultBalance) : "—"} detail={runtime ? "Funds held by the on-chain contract" : "Created and funded by the Owner"} icon="shield" /><BalanceCard tone="budget" label="Available policy budget" value={snapshot ? formatAda(snapshot.availableBudgetAda) : "—"} detail={snapshot ? `${formatAda(snapshot.accumulatedSpendAda)} tADA used of ${formatAda(snapshot.periodBudgetAda)}` : "Appears after Vault creation"} icon="shield" /><BalanceCard tone="wallet" label="CIP-30 wallet balance" value={balance === null ? "—" : formatAda(balance)} detail={wallet ? `${walletName} · ${activeLabel}` : "Connect a wallet to read it"} icon="wallet" /></section>
      {snapshot && <div className="budget-meter-row"><span>Budget utilization</span><div className="meter"><span style={{ width: `${Math.min(100, (snapshot.accumulatedSpendAda / snapshot.periodBudgetAda) * 100)}%` }} /></div><strong>{formatAda(snapshot.availableBudgetAda)} tADA remaining</strong></div>}
      <div className="content-grid">
        <div className="main-column">
          <section className="panel policy-overview"><div className="panel-heading"><div><p className="eyebrow">Live policy rail</p><h2>Every payment must clear four gates</h2><p className="panel-intro">The dashboard reflects the Vault datum and the active CIP-30 identity. No policy is implied before it exists on-chain.</p></div><StatusPill tone={authorizationTone}>{authorizationState}</StatusPill></div>{runtime && <p className="panel-intro authorization-detail">{authorizationDetail}</p>}<div className="policy-grid"><PolicyStep number="01" title="Agent signature" detail={agentPolicyDetail} status={agentPolicyStatus} /><PolicyStep number="02" title="Transaction cap" detail={snapshot ? `${formatAda(snapshot.perTransactionAda)} tADA maximum` : "Configured during Vault creation"} status={snapshot ? "ready" : "pending"} /><PolicyStep number="03" title="Period budget" detail={snapshot ? `${formatAda(snapshot.availableBudgetAda)} tADA available` : "Read from the on-chain datum"} status={snapshot ? "ready" : "pending"} /><PolicyStep number="04" title="Recipient allow-list" detail={runtime ? `${runtime.definition.recipients.length} authorized address${runtime.definition.recipients.length === 1 ? "" : "es"}` : "No recipients registered yet"} status={runtime && runtime.definition.recipients.length ? "ready" : "pending"} /></div></section>
          <section className="panel policy-panel"><div className="panel-heading"><div><p className="eyebrow">Execution guardrails</p><h2>Every payment carries its policy rail</h2></div><StatusPill tone={runtime ? "green" : "amber"}>{runtime ? "Validated on-chain" : "Awaiting Vault"}</StatusPill></div><div className="policy-rail"><div className="rail-step rail-pass"><span className="rail-number">01</span><div><strong>Agent signature</strong><span>Cryptographic identity is required</span></div><Icon name="check" /></div><span className="rail-line" /><div className="rail-step rail-pass"><span className="rail-number">02</span><div><strong>Amount limit</strong><span>{snapshot ? `${formatAda(snapshot.perTransactionAda)} tADA maximum` : "Not configured"}</span></div><Icon name="check" /></div><span className="rail-line" /><div className="rail-step rail-pass"><span className="rail-number">03</span><div><strong>Period budget</strong><span>{snapshot ? `${formatAda(snapshot.availableBudgetAda)} tADA remaining` : "Not configured"}</span></div><Icon name="check" /></div><span className="rail-line" /><div className="rail-step rail-pass"><span className="rail-number">04</span><div><strong>Recipient allow-list</strong><span>{runtime ? `${runtime.definition.recipients.length} authorized address${runtime.definition.recipients.length === 1 ? "" : "es"}` : "Not configured"}</span></div><Icon name="check" /></div></div></section>
          <section className="panel"><div className="panel-heading"><div><p className="eyebrow">Operator actions</p><h2>{activeLabel}</h2></div><span className="panel-note">{role === "owner" ? "Owner signature required" : "Agent signature required"}</span></div>{role === "owner" ? <div className="action-grid"><button className="action-card" onClick={() => setConfigOpen(true)}><span className="action-icon action-icon-emerald"><Icon name="shield" /></span><span><strong>{definition ? "Vault configuration" : "Create a Vault"}</strong><small>{definition ? "Update limits and recipients" : "Settings · mint · fund"}</small></span><Icon name="arrow" /></button><button className="action-card" onClick={() => void revokeProposal()} disabled={!canOwner || revocationPending || agentAuthorizationRevoked || Boolean(busy)}><span className="action-icon action-icon-amber"><Icon name="alert" /></span><span><strong>Revoke agent</strong><small>{revocationPending ? "Proposal already confirmed" : agentAuthorizationRevoked ? "Already revoked" : "Propose a Settings change"}</small></span><Icon name="arrow" /></button><button className="action-card" onClick={() => void revokeApply()} disabled={!canOwner || !revocationCanApply || Boolean(busy)}><span className="action-icon action-icon-blue"><Icon name="check" /></span><span><strong>Apply revocation</strong><small>{applyRevocationDetail}</small></span><Icon name="arrow" /></button><button className="action-card action-danger" onClick={() => void close()} disabled={!canOwner || Boolean(busy)}><span className="action-icon action-icon-red"><Icon name="wallet" /></span><span><strong>Recover funds</strong><small>Close Vault to Owner</small></span><Icon name="arrow" /></button></div> : <div className="agent-actions"><div className="pay-form"><label>Authorized recipient<select value={recipient || recipientOptions[0] || ""} onChange={(event) => setRecipient(event.target.value)} disabled={!runtime}>{recipientOptions.length ? recipientOptions.map((item) => <option key={item} value={item}>{shorten(item, 16, 10)}</option>) : <option value="">Load a Vault first</option>}</select></label><label>Payment amount<input type="number" min="0.1" step="0.1" value={paymentAda} onChange={(event) => setPaymentAda(event.target.value)} /><span className="input-suffix">tADA</span></label><button className="button button-primary" onClick={() => void pay()} disabled={!canAgentExecution || Boolean(busy)}>{busy === "Authorized payment" ? "Waiting for signature…" : "Request payment"}<Icon name="arrow" /></button></div><div className="rejection-demo"><div><strong>Test a 15 tADA rejection</strong><span>Builds exactly 15 tADA and evaluates it against the 10 tADA transaction cap. Nothing is submitted.</span></div><button className="button button-quiet" onClick={() => void probe()} disabled={!canAgentIdentity || Boolean(busy)}>Run policy check</button></div></div>}</section>
          {runtime && <details className="panel identity-panel collapsible-panel"><summary className="panel-heading"><div><p className="eyebrow">Public contract identity</p><h2>Addresses & policies</h2></div><span className="panel-note">Preprod only</span></summary><AddressRow label="Vault script" value={runtime.vaultAddress} /><AddressRow label="Settings script" value={runtime.settingsAddress} /><AddressRow label="Vault policy" value={runtime.walletHash} /><AddressRow label="Settings policy" value={runtime.settingsPolicy} /></details>}
        </div>
        <aside className="side-column"><section className="panel connection-panel"><div className="panel-heading"><div><p className="eyebrow">Connectivity</p><h2>Bring your own wallet</h2></div><StatusPill tone={wallet && provider ? "green" : "amber"}>{wallet && provider ? "Ready" : "Setup"}</StatusPill></div><div className="connection-block"><span className="step-index">01</span><div className="connection-copy"><strong>Preprod provider</strong><span>{provider ? `${providerConfig.mode === "demeter" ? "Demeter" : "Blockfrost"} is responding` : "No API key is stored by AgentVault"}</span></div><button className="text-button" onClick={() => setConfigOpen(true)}>{provider ? "Edit" : "Configure"}</button></div><div className="connection-block"><span className="step-index">02</span><div className="connection-copy"><strong>CIP-30 wallet</strong><span>{wallet ? `${walletName} connected` : "No mnemonic or private key required"}</span></div>{wallet ? <StatusPill tone="green">Connected</StatusPill> : <span className="connection-action">Choose below</span>}</div>{wallet && <><AddressRow label="Active address" value={activeWalletIdentity?.address} /><div className={`wallet-identity ${roleIdentityMatches ? "wallet-identity-ok" : "wallet-identity-warning"}`}><span className="status-dot" />{identityStatus}</div><button className="text-button switch-wallet" onClick={disconnectWallet} disabled={Boolean(busy)}>Disconnect / Switch wallet</button></>}{wallets.length ? <div className="wallet-list">{wallets.map((item) => <button className={`wallet-option ${walletName === item.name ? "selected" : ""}`} key={item.name} onClick={() => void connectWallet(item.name)} disabled={Boolean(busy)}>{item.icon ? <img src={item.icon} alt="" /> : <span className="wallet-fallback"><Icon name="wallet" /></span>}<span>{item.name}</span><small>{item.version}</small></button>)}</div> : <div className="empty-wallet"><Icon name="wallet" /><span>No CIP-30 wallets detected in this browser.</span><a href="https://cips.cardano.org/cips/cip30" target="_blank" rel="noreferrer">Read about CIP-30 <Icon name="external" /></a></div>}</section><section className="panel activity-panel"><div className="panel-heading"><div><p className="eyebrow">Chain activity</p><h2>Recent operations</h2></div><span className="panel-note">Verified links</span></div>{activity.length ? <ul className="activity-list">{activity.slice(0, 8).map((tx, index) => <ActivityItem tx={tx} key={`${tx.hash}-${index}`} />)}</ul> : <div className="empty-activity"><span className="empty-orbit"><Icon name="arrow" /></span><strong>No dashboard activity yet</strong><span>Confirmed transactions and rejected policy checks will appear here.</span></div>}</section></aside>
      </div>
    </main>
    {configOpen && <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setConfigOpen(false); }}>
      <section className="modal" role="dialog" aria-modal="true" aria-labelledby="config-title" aria-describedby="config-help">
        <div className="modal-header"><div><p className="eyebrow">Preprod connection</p><h2 id="config-title">Provider & Vault setup</h2></div><button className="icon-button" onClick={() => setConfigOpen(false)} aria-label="Close setup">×</button></div>
        <div className="provider-tabs" role="tablist" aria-label="Provider selection"><button role="tab" aria-selected={providerConfig.mode === "demeter"} className={providerConfig.mode === "demeter" ? "active" : ""} onClick={() => setProviderConfig({ ...providerConfig, mode: "demeter" })}>Demeter</button><button role="tab" aria-selected={providerConfig.mode === "blockfrost"} className={providerConfig.mode === "blockfrost" ? "active" : ""} onClick={() => setProviderConfig({ ...providerConfig, mode: "blockfrost" })}>Blockfrost</button></div>
        <label>Endpoint{providerConfig.mode === "demeter" && <input value={providerConfig.endpoint} onChange={(event) => setProviderConfig({ ...providerConfig, endpoint: event.target.value })} placeholder="https://…dmtr.host/api/v0/" autoComplete="url" />}</label>
        <label>{providerConfig.mode === "demeter" ? "Project API key" : "Blockfrost project ID"}<input type="password" value={providerConfig.projectId} onChange={(event) => setProviderConfig({ ...providerConfig, projectId: event.target.value })} placeholder="Enter for this browser session" autoComplete="off" /></label>
        <p className="form-help" id="config-help">The provider credential is entered at runtime and kept only in this browser session. AgentVault never asks for a mnemonic or private key.</p>
        <button className="button button-primary full-width" onClick={() => { void connectProvider(); setConfigOpen(false); }}>Connect Preprod provider <Icon name="arrow" /></button>
        {!definition && <div className="vault-setup-form">
          <div className="form-divider"><span>Vault parameters</span></div>
          <label>Confirmed Settings transaction hash (optional)<input value={settingsTxHash} onChange={(event) => setSettingsTxHash(event.target.value)} placeholder="64 hex characters to resume" inputMode="text" /><span className="form-help">Use only after Cardanoscan shows the Settings UTxO is confirmed; this skips the completed Settings step.</span></label>
          <label>Confirmed Vault mint transaction hash (optional)<input value={mintTxHash} onChange={(event) => setMintTxHash(event.target.value)} placeholder="64 hex characters to resume funding" inputMode="text" /><span className="form-help">Use only when Cardanoscan shows the Vault NFT is confirmed; this skips the completed mint step.</span></label>
          <label>Agent payment key hash<input value={agentKeyHash} onChange={(event) => setAgentKeyHash(event.target.value)} placeholder="56 hex characters" inputMode="text" /></label>
          <div className="form-columns">
            <label>Per-transaction cap<input type="number" min="1" step="0.5" value={perTransactionAda} onChange={(event) => setPerTransactionAda(event.target.value)} /><span className="input-suffix">tADA</span></label>
            <label>Period budget<input type="number" min="1" step="0.5" value={periodBudgetAda} onChange={(event) => setPeriodBudgetAda(event.target.value)} /><span className="input-suffix">tADA</span></label>
          </div>
          <div className="form-columns">
            <label>Period length<input type="number" min="1" step="1" value={budgetIntervalMinutes} onChange={(event) => setBudgetIntervalMinutes(event.target.value)} /><span className="input-suffix">min</span></label>
            <label>Initial funding<input type="number" min="2" step="1" value={fundingAda} onChange={(event) => setFundingAda(event.target.value)} /><span className="input-suffix">tADA</span></label>
          </div>
          <label>Authorized recipient addresses<textarea value={recipientsText} onChange={(event) => setRecipientsText(event.target.value)} placeholder="One Cardano address per line or space" rows={3} /></label>
          <button className="button button-primary full-width" onClick={() => { setConfigOpen(false); void create(); }} disabled={!canOwner || Boolean(busy)}>{mintTxHash.trim() ? "Resume funding only" : settingsTxHash.trim() ? "Resume mint & fund Vault" : "Create, mint & fund Vault"} <Icon name="arrow" /></button>
        </div>}
        {definition && <div className="vault-setup-form"><div className="form-divider"><span>Manage recipient allow-list</span></div><label>Authorized recipient addresses<textarea value={recipientsText || definition.recipients.join("\n")} onChange={(event) => setRecipientsText(event.target.value)} rows={3} /></label><button className="button button-quiet full-width" onClick={() => { setConfigOpen(false); void updateList(); }} disabled={!canOwner || Boolean(busy)}>Update allow-list <Icon name="arrow" /></button></div>}
      </section>
    </div>}
    <footer className="footer"><span><span className="footer-led" />Preprod only · no mainnet access</span><span>ContractsLibrary v0.1.0 · MeshJS 1.9.2</span><a href="https://github.com/JC-JorgeConti/agentvault-cardano" target="_blank" rel="noreferrer">Open repository <Icon name="external" /></a></footer>
  </div>;
}
