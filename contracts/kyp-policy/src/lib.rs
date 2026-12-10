//! # KYP policy
//!
//! A policy contract for OpenZeppelin `stellar-accounts` smart accounts that
//! enforces the Stellar profile of KYP (Know Your Payment) on chain:
//!
//! 1. **Evaluator co-signature.** A token transfer is authorized only when the
//!    evaluator configured by the operator is among the authenticated signers,
//!    together with at least one other signer of the rule (the agent). The
//!    evaluator signs the account's auth digest for that exact transfer, so an
//!    `allow` verdict cannot be replayed for another payee or amount.
//! 2. **A cap the evaluator cannot waive.** Each transfer is valued in USD
//!    with a SEP-40 price oracle and rejected above the operator's cap. A
//!    missing or stale price rejects the payment.
//!
//! Anything that is not `transfer` on the rule's contract is rejected, so the
//! rule cannot be used to `approve` an allowance and sidestep the check.
//!
//! The contract is shared: any smart account can install it. It has no admin
//! and no upgrade path. It never holds funds.
//!
//! **Unaudited. Experimental. Do not use with funds you cannot lose.**
#![no_std]

use soroban_sdk::{
    auth::{Context, ContractContext},
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    panic_with_error, symbol_short, Address, Env, Symbol, TryFromVal, Vec,
};
use stellar_accounts::{
    policies::Policy,
    smart_account::{ContextRule, ContextRuleType, Signer},
};

#[cfg(test)]
mod test;

/// Decimals of every USD figure this contract stores or emits.
pub const USD_DECIMALS: u32 = 7;
/// Upper bound accepted for asset and oracle decimals.
pub const MAX_DECIMALS: u32 = 18;

const DAY_IN_LEDGERS: u32 = 17280;
const TTL_EXTEND_TO: u32 = 30 * DAY_IN_LEDGERS;
const TTL_THRESHOLD: u32 = TTL_EXTEND_TO - DAY_IN_LEDGERS;

// ################## ORACLE (SEP-40) ##################

/// Asset identifier of a SEP-40 oracle such as Reflector.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

/// Price record of a SEP-40 oracle. `timestamp` is in seconds.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

/// The part of SEP-40 this policy reads.
#[allow(unused)]
#[contractclient(name = "PriceOracleClient")]
trait PriceOracle {
    fn lastprice(e: Env, asset: Asset) -> Option<PriceData>;
    fn decimals(e: Env) -> u32;
}

// ################## TYPES ##################

/// Installation parameters, chosen by the operator of the smart account.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct KypPolicyParams {
    /// The evaluator. Must be one of the signers of the context rule.
    pub evaluator: Signer,
    /// SEP-40 oracle that prices the paid asset in USD.
    pub oracle: Address,
    /// How the oracle names the asset the rule's contract transfers.
    pub oracle_asset: Asset,
    /// Decimals of the transferred asset on this network (USDC: 7).
    pub asset_decimals: u32,
    /// Cap per payment in USD, with [`USD_DECIMALS`] decimals.
    pub cap_usd: i128,
    /// Oldest oracle price accepted, in seconds.
    pub max_price_age: u64,
}

#[contracttype]
pub enum StorageKey {
    Config(Address, u32),
}

#[contracterror]
#[derive(Copy, Clone, Debug, PartialEq)]
#[repr(u32)]
pub enum KypPolicyError {
    /// The policy is not installed for this account and rule.
    NotInstalled = 4200,
    AlreadyInstalled = 4201,
    /// The rule must be a `CallContract` rule.
    OnlyCallContractAllowed = 4202,
    InvalidParams = 4203,
    /// The evaluator is not a signer of the rule the policy is attached to.
    EvaluatorNotInRule = 4204,
    /// No verdict: the evaluator did not sign this payment.
    EvaluatorSignatureMissing = 4205,
    /// The evaluator alone cannot move funds.
    AgentSignatureMissing = 4206,
    /// Only `transfer(from, to, amount)` is allowed under this rule.
    OnlyTransferAllowed = 4207,
    NegativeAmount = 4208,
    PriceUnavailable = 4209,
    StalePrice = 4210,
    CapExceeded = 4211,
    MathOverflow = 4212,
}

#[contractevent]
#[derive(Clone, Debug)]
pub struct KypInstalled {
    #[topic]
    pub smart_account: Address,
    pub context_rule_id: u32,
    pub evaluator: Signer,
    pub oracle: Address,
    pub cap_usd: i128,
}

#[contractevent]
#[derive(Clone, Debug)]
pub struct KypCapChanged {
    #[topic]
    pub smart_account: Address,
    pub context_rule_id: u32,
    pub cap_usd: i128,
}

#[contractevent]
#[derive(Clone, Debug)]
pub struct KypUninstalled {
    #[topic]
    pub smart_account: Address,
    pub context_rule_id: u32,
}

/// One payment that carried the evaluator's signature and passed the cap.
#[contractevent]
#[derive(Clone, Debug)]
pub struct KypEnforced {
    #[topic]
    pub smart_account: Address,
    #[topic]
    pub payee: Address,
    pub context_rule_id: u32,
    pub amount: i128,
    pub usd_value: i128,
}

// ################## CONTRACT ##################

#[contract]
pub struct KypPolicy;

#[contractimpl]
impl Policy for KypPolicy {
    type AccountParams = KypPolicyParams;

    fn enforce(
        e: &Env,
        context: Context,
        authenticated_signers: Vec<Signer>,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        smart_account.require_auth();
        let cfg = read_config(e, context_rule.id, &smart_account);

        if !authenticated_signers.contains(&cfg.evaluator) {
            panic_with_error!(e, KypPolicyError::EvaluatorSignatureMissing)
        }
        if authenticated_signers.len() < 2 {
            panic_with_error!(e, KypPolicyError::AgentSignatureMissing)
        }

        let (payee, amount) = transfer_args(e, &context);
        if amount < 0 {
            panic_with_error!(e, KypPolicyError::NegativeAmount)
        }

        // A zero transfer moves nothing; do not make it depend on the oracle.
        let usd_value = if amount == 0 { 0 } else { usd_value(e, &cfg, amount) };
        if usd_value > cfg.cap_usd {
            panic_with_error!(e, KypPolicyError::CapExceeded)
        }

        KypEnforced {
            smart_account,
            payee,
            context_rule_id: context_rule.id,
            amount,
            usd_value,
        }
        .publish(e);
    }

    fn install(
        e: &Env,
        install_params: Self::AccountParams,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        smart_account.require_auth();

        if !matches!(context_rule.context_type, ContextRuleType::CallContract(_)) {
            panic_with_error!(e, KypPolicyError::OnlyCallContractAllowed)
        }
        if install_params.cap_usd <= 0
            || install_params.max_price_age == 0
            || install_params.asset_decimals > MAX_DECIMALS
        {
            panic_with_error!(e, KypPolicyError::InvalidParams)
        }
        if !context_rule.signers.contains(&install_params.evaluator) {
            panic_with_error!(e, KypPolicyError::EvaluatorNotInRule)
        }

        let key = StorageKey::Config(smart_account.clone(), context_rule.id);
        if e.storage().persistent().has(&key) {
            panic_with_error!(e, KypPolicyError::AlreadyInstalled)
        }
        e.storage().persistent().set(&key, &install_params);

        KypInstalled {
            smart_account,
            context_rule_id: context_rule.id,
            evaluator: install_params.evaluator,
            oracle: install_params.oracle,
            cap_usd: install_params.cap_usd,
        }
        .publish(e);
    }

    fn uninstall(e: &Env, context_rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();

        let key = StorageKey::Config(smart_account.clone(), context_rule.id);
        if !e.storage().persistent().has(&key) {
            panic_with_error!(e, KypPolicyError::NotInstalled)
        }
        e.storage().persistent().remove(&key);

        KypUninstalled { smart_account, context_rule_id: context_rule.id }.publish(e);
    }
}

#[contractimpl]
impl KypPolicy {
    /// Changes the USD cap. Authorized by the smart account itself, which
    /// means by the operator's own rule, not by the agent's payment rule.
    pub fn set_cap(e: &Env, cap_usd: i128, context_rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();
        if cap_usd <= 0 {
            panic_with_error!(e, KypPolicyError::InvalidParams)
        }
        let mut cfg = read_config(e, context_rule.id, &smart_account);
        cfg.cap_usd = cap_usd;
        e.storage()
            .persistent()
            .set(&StorageKey::Config(smart_account.clone(), context_rule.id), &cfg);

        KypCapChanged { smart_account, context_rule_id: context_rule.id, cap_usd }.publish(e);
    }

    /// Returns the configuration installed for an account and rule.
    pub fn get_config(e: &Env, context_rule_id: u32, smart_account: Address) -> KypPolicyParams {
        read_config(e, context_rule_id, &smart_account)
    }
}

// ################## HELPERS ##################

fn read_config(e: &Env, context_rule_id: u32, smart_account: &Address) -> KypPolicyParams {
    let key = StorageKey::Config(smart_account.clone(), context_rule_id);
    match e.storage().persistent().get::<_, KypPolicyParams>(&key) {
        Some(cfg) => {
            e.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
            cfg
        }
        None => panic_with_error!(e, KypPolicyError::NotInstalled),
    }
}

/// Extracts `(to, amount)` from a `transfer(from, to, amount)` context and
/// rejects every other call.
fn transfer_args(e: &Env, context: &Context) -> (Address, i128) {
    if let Context::Contract(ContractContext { fn_name, args, .. }) = context {
        if fn_name == &symbol_short!("transfer") && args.len() == 3 {
            let to = args.get(1).and_then(|v| Address::try_from_val(e, &v).ok());
            let amount = args.get(2).and_then(|v| i128::try_from_val(e, &v).ok());
            if let (Some(to), Some(amount)) = (to, amount) {
                return (to, amount);
            }
        }
    }
    panic_with_error!(e, KypPolicyError::OnlyTransferAllowed)
}

/// Values `amount` in USD with [`USD_DECIMALS`] decimals, rounding up so the
/// cap is never exceeded by a rounding error.
fn usd_value(e: &Env, cfg: &KypPolicyParams, amount: i128) -> i128 {
    let oracle = PriceOracleClient::new(e, &cfg.oracle);
    let Some(PriceData { price, timestamp }) = oracle.lastprice(&cfg.oracle_asset) else {
        panic_with_error!(e, KypPolicyError::PriceUnavailable)
    };
    if price <= 0 {
        panic_with_error!(e, KypPolicyError::PriceUnavailable)
    }
    if e.ledger().timestamp().saturating_sub(timestamp) > cfg.max_price_age {
        panic_with_error!(e, KypPolicyError::StalePrice)
    }
    let oracle_decimals = oracle.decimals();
    if oracle_decimals > MAX_DECIMALS {
        panic_with_error!(e, KypPolicyError::PriceUnavailable)
    }

    let overflow = || -> ! { panic_with_error!(e, KypPolicyError::MathOverflow) };
    let raw = amount.checked_mul(price).unwrap_or_else(|| overflow());
    let from_decimals = cfg.asset_decimals + oracle_decimals;
    if from_decimals >= USD_DECIMALS {
        let div = 10i128.pow(from_decimals - USD_DECIMALS);
        // ceil(raw / div) for raw >= 0 and div > 0
        raw.checked_add(div - 1).unwrap_or_else(|| overflow()) / div
    } else {
        raw.checked_mul(10i128.pow(USD_DECIMALS - from_decimals)).unwrap_or_else(|| overflow())
    }
}
