//// Focused AgentVault adversarial tests.
////
//// The fixtures model the ledger checks that matter to the protocol: the
//// owner is the immutable admin credential, the agent is the Settings member,
//// and the delegated ContractsLibrary scripts enforce the spend policy.

use aiken/interval
use cardano/address.{Address, Script, VerificationKey, from_script, from_verification_key}
use cardano/assets.{Assets}
use cardano/transaction.{InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder}
use contracts_library/settings/types as settings_types
use contracts_library/smart_wallet/types.{Spend, UpdatePermissions, WalletConfig, WalletDatum}
use contracts_library/smart_wallet/withdrawal_scripts/lovelace_spending_period_limit_logic.{
  SpendingPeriodState,
}
use agent_vault
use withdrawal_scripts/full_recipient_allow_list
use withdrawal_scripts/lovelace_spending_limit
use withdrawal_scripts/lovelace_spending_period_limit

const tx_id =
  #"0000000000000000000000000000000000000000000000000000000000000000"

const wallet_hash =
  #"b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1"

const wallet_token = "agentvault"
const settings_policy =
  #"c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1"
const settings_token = "settings"
const owner_key =
  #"adadadadadadadadadadadadadadadadadadadadadadadadadadadad"
const agent_key =
  #"a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1"
const allowed_recipient =
  #"d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1"
const unauthorized_recipient =
  #"e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1"

const per_tx_policy =
  #"51515151515151515151515151515151515151515151515151515151"
const period_policy =
  #"52525252525252525252525252525252525252525252525252525252"
const recipient_policy =
  #"53535353535353535353535353535353535353535353535353535353"

type PerTransactionRole {
  PerTransactionRole
}

type RecipientRole {
  UnusedRecipientRole
  RecipientRole
}

const ada = 1_000_000
const interval_ms = 1_000
const per_tx_bound = 5 * ada
const period_budget = 10 * ada

fn seed() -> OutputReference {
  OutputReference { transaction_id: tx_id, output_index: 9 }
}

fn wallet_ref() -> OutputReference {
  OutputReference { transaction_id: tx_id, output_index: 0 }
}

fn nft_value(lovelace: Int) -> Assets {
  assets.from_lovelace(lovelace) |> assets.add(wallet_hash, wallet_token, 1)
}

fn per_transaction_marker() -> Data {
  let value: Data = PerTransactionRole
  value
}

fn recipient_marker() -> Data {
  let value: Data = RecipientRole
  value
}

fn period_state(period: Int, acc_spend: Int) -> Data {
  let state: Data = SpendingPeriodState { period, acc_spend }
  state
}

fn wallet_out(
  value: Assets,
  spenders: Pairs<ByteArray, Data>,
  depositors: Pairs<ByteArray, Data>,
) -> Output {
  Output {
    address: from_script(wallet_hash),
    value,
    datum: InlineDatum(WalletDatum { spenders, depositors }),
    reference_script: None,
  }
}

fn wallet_in(output: Output) -> Input {
  Input { output_reference: wallet_ref(), output }
}

fn settings_input() -> Input {
  Input {
    output_reference: OutputReference { transaction_id: tx_id, output_index: 7 },
    output: Output {
      address: from_script(settings_policy),
      value: assets.from_lovelace(2 * ada)
        |> assets.add(settings_policy, settings_token, 1),
      datum: InlineDatum(
        settings_types.SettingsDatum {
          current: WalletConfig { members: [agent_key], threshold: 1 },
          next: None,
          next_apply: None,
        },
      ),
      reference_script: None,
    },
  }
}

fn spenders(state: Data) -> Pairs<ByteArray, Data> {
  [
    Pair(per_tx_policy, per_transaction_marker()),
    Pair(period_policy, state),
    Pair(recipient_policy, recipient_marker()),
  ]
}

fn agent_tx() -> Transaction {
  Transaction {
    ..placeholder,
    reference_inputs: [settings_input()],
    extra_signatories: [agent_key],
  }
}

fn owner_tx() -> Transaction {
  Transaction { ..placeholder, extra_signatories: [owner_key] }
}

fn payout(address: Address, amount: Int) -> Output {
  Output {
    address,
    value: assets.from_lovelace(amount),
    datum: NoDatum,
    reference_script: None,
  }
}

fn spend_tx(
  old_state: Data,
  new_state: Data,
  new_lovelace: Int,
  recipient: Address,
  payout_lovelace: Int,
) -> Transaction {
  let current_spenders = spenders(old_state)
  let next_spenders = spenders(new_state)
  Transaction {
    ..agent_tx(),
    inputs: [wallet_in(wallet_out(nft_value(100 * ada), current_spenders, []))],
    outputs: [
      wallet_out(nft_value(new_lovelace), next_spenders, []),
      payout(recipient, payout_lovelace),
    ],
    withdrawals: [
      Pair(Script(per_tx_policy), 0),
      Pair(Script(period_policy), 0),
      Pair(Script(recipient_policy), 0),
    ],
    validity_range: interval.between(2 * interval_ms + 1, 2 * interval_ms + 500),
  }
}

fn core_spend(datum: WalletDatum, tx: Transaction) -> Bool {
  agent_vault.agent_vault.spend(
    seed(),
    settings_policy,
    settings_token,
    wallet_token,
    VerificationKey(owner_key),
    Some(datum),
    Spend,
    wallet_ref(),
    tx,
  )
}

fn per_tx_policy_accepts(tx: Transaction) -> Bool {
  lovelace_spending_limit.lovelace_spending_limit.withdraw(
    Script(wallet_hash),
    wallet_token,
    per_tx_bound,
    0,
    Script(per_tx_policy),
    tx,
  )
}

fn period_policy_accepts(tx: Transaction) -> Bool {
  lovelace_spending_period_limit.lovelace_spending_period_limit.withdraw(
    Script(wallet_hash),
    wallet_token,
    interval_ms,
    period_budget,
    0,
    Script(period_policy),
    tx,
  )
}

fn recipient_policy_accepts(tx: Transaction) -> Bool {
  full_recipient_allow_list.full_recipient_allow_list.withdraw(
    Script(wallet_hash),
    wallet_token,
    [from_verification_key(allowed_recipient)],
    0,
    Script(recipient_policy),
    tx,
  )
}

test control_agent_spend_is_valid() {
  let old_state = period_state(0, 0)
  let new_state = period_state(3 * interval_ms, 2 * ada)
  let tx = spend_tx(
    old_state,
    new_state,
    98 * ada,
    from_verification_key(allowed_recipient),
    2 * ada,
  )
  let datum = WalletDatum { spenders: spenders(old_state), depositors: [] }
  and {
    core_spend(datum, tx),
    per_tx_policy_accepts(tx),
    period_policy_accepts(tx),
    recipient_policy_accepts(tx),
  }
}

test rejects_missing_agent_signature() fail {
  let tx = Transaction {
    ..spend_tx(
      period_state(0, 0),
      period_state(3 * interval_ms, 2 * ada),
      98 * ada,
      from_verification_key(allowed_recipient),
      2 * ada,
    ),
    extra_signatories: [],
  }
  core_spend(
    WalletDatum { spenders: spenders(period_state(0, 0)), depositors: [] },
    tx,
  )
}

test rejects_vault_without_mandatory_policies() fail {
  let tx = Transaction {
    ..agent_tx(),
    inputs: [wallet_in(wallet_out(nft_value(100 * ada), [], []))],
    outputs: [
      wallet_out(nft_value(90 * ada), [], []),
      payout(from_verification_key(allowed_recipient), 10 * ada),
    ],
  }
  agent_vault.agent_vault.spend(
    seed(),
    settings_policy,
    settings_token,
    wallet_token,
    VerificationKey(owner_key),
    Some(WalletDatum { spenders: [], depositors: [] }),
    Spend,
    wallet_ref(),
    tx,
  )
}

test rejects_excess_per_transaction_budget() fail {
  let tx = spend_tx(
    period_state(0, 0),
    period_state(3 * interval_ms, 6 * ada),
    94 * ada,
    from_verification_key(allowed_recipient),
    6 * ada,
  )
  let datum = WalletDatum { spenders: spenders(period_state(0, 0)), depositors: [] }
  and { core_spend(datum, tx), per_tx_policy_accepts(tx) }
}

test rejects_unauthorized_recipient() fail {
  let tx = spend_tx(
    period_state(0, 0),
    period_state(3 * interval_ms, 2 * ada),
    98 * ada,
    from_verification_key(unauthorized_recipient),
    2 * ada,
  )
  let datum = WalletDatum { spenders: spenders(period_state(0, 0)), depositors: [] }
  and { core_spend(datum, tx), recipient_policy_accepts(tx) }
}

test rejects_period_double_counting() fail {
  let tx = spend_tx(
    period_state(0, 9 * ada),
    period_state(3 * interval_ms, 9 * ada),
    98 * ada,
    from_verification_key(allowed_recipient),
    2 * ada,
  )
  let datum = WalletDatum {
    spenders: spenders(period_state(0, 9 * ada)),
    depositors: [],
  }
  and { core_spend(datum, tx), period_policy_accepts(tx) }
}

test rejects_altered_policy_set() fail {
  let old_state = period_state(0, 0)
  let tx = Transaction {
    ..agent_tx(),
    inputs: [wallet_in(wallet_out(nft_value(100 * ada), spenders(old_state), []))],
    outputs: [
      wallet_out(
        nft_value(98 * ada),
        [
          Pair(per_tx_policy, per_transaction_marker()),
          Pair(period_policy, old_state),
        ],
        [],
      ),
      payout(from_verification_key(allowed_recipient), 2 * ada),
    ],
  }
  core_spend(
    WalletDatum { spenders: spenders(old_state), depositors: [] },
    tx,
  )
}

test rejects_wrong_policy_role_order() fail {
  let state = period_state(0, 0)
  let tx = spend_tx(
    state,
    period_state(3 * interval_ms, 2 * ada),
    98 * ada,
    from_verification_key(allowed_recipient),
    2 * ada,
  )
  let wrong_roles: WalletDatum = WalletDatum {
    spenders: [
      Pair(per_tx_policy, recipient_marker()),
      Pair(period_policy, state),
      Pair(recipient_policy, per_transaction_marker()),
    ],
    depositors: [],
  }
  core_spend(wrong_roles, tx)
}

test owner_can_update_permissions() {
  let state = period_state(0, 0)
  let datum = WalletDatum { spenders: spenders(state), depositors: [] }
  let tx = Transaction {
    ..owner_tx(),
    inputs: [wallet_in(wallet_out(nft_value(10 * ada), datum.spenders, []))],
    outputs: [wallet_out(nft_value(10 * ada), datum.spenders, [])],
  }
  agent_vault.agent_vault.spend(
    seed(),
    settings_policy,
    settings_token,
    wallet_token,
    VerificationKey(owner_key),
    Some(datum),
    UpdatePermissions { out_ix: 0 },
    wallet_ref(),
    tx,
  )
}
