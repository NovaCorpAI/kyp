#![cfg(test)]
extern crate std;

use soroban_sdk::{
    auth::{Context, ContractContext},
    contract, contractimpl, contracttype, symbol_short,
    testutils::{Address as _, Events as _, Ledger as _},
    vec, Address, Bytes, Env, IntoVal, String, Symbol, Vec,
};
use stellar_accounts::smart_account::{ContextRule, ContextRuleType, Signer};

use crate::{Asset, KypPolicy, KypPolicyClient, KypPolicyError, KypPolicyParams, PriceData};

// ---------- mock SEP-40 oracle ----------

#[contracttype]
enum OracleKey {
    Price,
}

#[contract]
struct MockOracle;

#[contractimpl]
impl MockOracle {
    pub fn set(e: Env, price: Option<PriceData>) {
        e.storage().instance().set(&OracleKey::Price, &price);
    }

    pub fn lastprice(e: Env, _asset: Asset) -> Option<PriceData> {
        e.storage().instance().get(&OracleKey::Price).unwrap_or(None)
    }

    pub fn decimals(_e: Env) -> u32 {
        14
    }
}

// ---------- fixture ----------

const NOW: u64 = 1_800_000_000;
const ONE_USD_PRICE: i128 = 100_000_000_000_000; // 1.0 with 14 decimals
const USDC: i128 = 10_000_000; // 1 USDC, 7 decimals
const CAP_5_USD: i128 = 5 * 10_000_000;

struct Fixture {
    e: Env,
    policy: KypPolicyClient<'static>,
    oracle: MockOracleClient<'static>,
    account: Address,
    token: Address,
    payee: Address,
    agent: Signer,
    evaluator: Signer,
    rule: ContextRule,
}

fn rule(e: &Env, token: &Address, signers: Vec<Signer>) -> ContextRule {
    ContextRule {
        id: 1,
        context_type: ContextRuleType::CallContract(token.clone()),
        name: String::from_str(e, "agent-payments"),
        signer_ids: Vec::from_iter(e, 0..signers.len()),
        signers,
        policies: Vec::new(e),
        policy_ids: Vec::new(e),
        valid_until: None,
    }
}

fn setup() -> Fixture {
    let e = Env::default();
    e.mock_all_auths();
    e.ledger().set_timestamp(NOW);

    let policy = KypPolicyClient::new(&e, &e.register(KypPolicy, ()));
    let oracle = MockOracleClient::new(&e, &e.register(MockOracle, ()));
    oracle.set(&Some(PriceData { price: ONE_USD_PRICE, timestamp: NOW - 60 }));

    let account = Address::generate(&e);
    let token = Address::generate(&e);
    let payee = Address::generate(&e);
    let verifier = Address::generate(&e);
    let agent = Signer::External(verifier.clone(), Bytes::from_array(&e, &[1u8; 32]));
    let evaluator = Signer::External(verifier, Bytes::from_array(&e, &[2u8; 32]));
    let rule = rule(&e, &token, vec![&e, agent.clone(), evaluator.clone()]);

    Fixture { e, policy, oracle, account, token, payee, agent, evaluator, rule }
}

impl Fixture {
    fn params(&self) -> KypPolicyParams {
        KypPolicyParams {
            evaluator: self.evaluator.clone(),
            oracle: self.oracle.address.clone(),
            oracle_asset: Asset::Other(Symbol::new(&self.e, "USDC")),
            asset_decimals: 7,
            cap_usd: CAP_5_USD,
            max_price_age: 600,
        }
    }

    fn install(&self) {
        self.policy.install(&self.params(), &self.rule, &self.account);
    }

    fn call(&self, fn_name: Symbol, amount: i128) -> Context {
        Context::Contract(ContractContext {
            contract: self.token.clone(),
            fn_name,
            args: vec![
                &self.e,
                self.account.clone().into_val(&self.e),
                self.payee.clone().into_val(&self.e),
                amount.into_val(&self.e),
            ],
        })
    }

    fn transfer(&self, amount: i128) -> Context {
        self.call(symbol_short!("transfer"), amount)
    }

    fn both(&self) -> Vec<Signer> {
        vec![&self.e, self.agent.clone(), self.evaluator.clone()]
    }
}

/// Asserts that a `try_` call failed with the given contract error.
macro_rules! assert_err {
    ($res:expr, $err:expr) => {
        assert_eq!(
            $res.err().expect("expected the call to fail"),
            Ok(soroban_sdk::Error::from_contract_error($err as u32))
        )
    };
}

// ---------- enforce ----------

#[test]
fn allows_transfer_signed_by_agent_and_evaluator() {
    let f = setup();
    f.install();
    f.policy.enforce(&f.transfer(3 * USDC), &f.both(), &f.rule, &f.account);
}

/// x402 facilitators reject a payment whose simulation shows any contract
/// event other than the token transfer, so `enforce` must stay silent.
#[test]
fn enforce_emits_no_events() {
    let f = setup();
    f.install();
    f.policy.enforce(&f.transfer(3 * USDC), &f.both(), &f.rule, &f.account);
    assert!(f.e.events().all().events().is_empty());
}

#[test]
fn allows_transfer_exactly_at_cap() {
    let f = setup();
    f.install();
    f.policy.enforce(&f.transfer(5 * USDC), &f.both(), &f.rule, &f.account);
}

#[test]
fn rejects_without_evaluator_signature() {
    let f = setup();
    f.install();
    let agent_only = vec![&f.e, f.agent.clone()];
    assert_err!(
        f.policy.try_enforce(&f.transfer(USDC), &agent_only, &f.rule, &f.account),
        KypPolicyError::EvaluatorSignatureMissing
    );
}

#[test]
fn rejects_two_signers_when_neither_is_the_evaluator() {
    let f = setup();
    f.install();
    let other = Signer::Delegated(Address::generate(&f.e));
    let signers = vec![&f.e, f.agent.clone(), other];
    assert_err!(
        f.policy.try_enforce(&f.transfer(USDC), &signers, &f.rule, &f.account),
        KypPolicyError::EvaluatorSignatureMissing
    );
}

#[test]
fn rejects_evaluator_alone() {
    let f = setup();
    f.install();
    let evaluator_only = vec![&f.e, f.evaluator.clone()];
    assert_err!(
        f.policy.try_enforce(&f.transfer(USDC), &evaluator_only, &f.rule, &f.account),
        KypPolicyError::AgentSignatureMissing
    );
}

#[test]
fn rejects_above_cap_even_with_evaluator_signature() {
    let f = setup();
    f.install();
    assert_err!(
        f.policy.try_enforce(&f.transfer(5 * USDC + 1), &f.both(), &f.rule, &f.account),
        KypPolicyError::CapExceeded
    );
}

#[test]
fn values_in_usd_and_rounds_up() {
    let f = setup();
    f.install();
    // 1.0000001 USD per unit: 5 units are worth a hair above 5 USD.
    f.oracle.set(&Some(PriceData { price: ONE_USD_PRICE + 10_000_000, timestamp: NOW }));
    assert_err!(
        f.policy.try_enforce(&f.transfer(5 * USDC), &f.both(), &f.rule, &f.account),
        KypPolicyError::CapExceeded
    );
    // At 0.50 USD per unit, 10 units fit the 5 USD cap and 10.0000001 do not.
    f.oracle.set(&Some(PriceData { price: ONE_USD_PRICE / 2, timestamp: NOW }));
    f.policy.enforce(&f.transfer(10 * USDC), &f.both(), &f.rule, &f.account);
    assert_err!(
        f.policy.try_enforce(&f.transfer(10 * USDC + 1), &f.both(), &f.rule, &f.account),
        KypPolicyError::CapExceeded
    );
}

#[test]
fn rejects_approve_and_other_calls() {
    let f = setup();
    f.install();
    assert_err!(
        f.policy.try_enforce(&f.call(symbol_short!("approve"), USDC), &f.both(), &f.rule, &f.account),
        KypPolicyError::OnlyTransferAllowed
    );
}

#[test]
fn rejects_negative_amount() {
    let f = setup();
    f.install();
    assert_err!(
        f.policy.try_enforce(&f.transfer(-1), &f.both(), &f.rule, &f.account),
        KypPolicyError::NegativeAmount
    );
}

#[test]
fn rejects_stale_price() {
    let f = setup();
    f.install();
    f.oracle.set(&Some(PriceData { price: ONE_USD_PRICE, timestamp: NOW - 601 }));
    assert_err!(
        f.policy.try_enforce(&f.transfer(USDC), &f.both(), &f.rule, &f.account),
        KypPolicyError::StalePrice
    );
}

#[test]
fn rejects_when_oracle_has_no_price() {
    let f = setup();
    f.install();
    f.oracle.set(&None);
    assert_err!(
        f.policy.try_enforce(&f.transfer(USDC), &f.both(), &f.rule, &f.account),
        KypPolicyError::PriceUnavailable
    );
    f.oracle.set(&Some(PriceData { price: 0, timestamp: NOW }));
    assert_err!(
        f.policy.try_enforce(&f.transfer(USDC), &f.both(), &f.rule, &f.account),
        KypPolicyError::PriceUnavailable
    );
}

#[test]
fn zero_transfer_does_not_need_the_oracle() {
    let f = setup();
    f.install();
    f.oracle.set(&None);
    f.policy.enforce(&f.transfer(0), &f.both(), &f.rule, &f.account);
}

#[test]
fn rejects_overflowing_amount() {
    let f = setup();
    f.install();
    assert_err!(
        f.policy.try_enforce(&f.transfer(i128::MAX), &f.both(), &f.rule, &f.account),
        KypPolicyError::MathOverflow
    );
}

#[test]
fn rejects_when_not_installed() {
    let f = setup();
    assert_err!(
        f.policy.try_enforce(&f.transfer(USDC), &f.both(), &f.rule, &f.account),
        KypPolicyError::NotInstalled
    );
}

#[test]
fn enforce_requires_the_smart_account_auth() {
    let f = setup();
    f.install();
    f.e.set_auths(&[]);
    assert!(f.policy.try_enforce(&f.transfer(USDC), &f.both(), &f.rule, &f.account).is_err());
}

// ---------- behaviour pinned by the security review (SECURITY.md) ----------

/// "At least one other signer of the rule": the second signature does not have
/// to be the agent's. An operator who adds a third signer to the payment rule
/// lets that signer pay together with the evaluator.
#[test]
fn evaluator_and_any_other_signer_of_the_rule_are_enough() {
    let f = setup();
    let third = Signer::Delegated(Address::generate(&f.e));
    let rule = rule(&f.e, &f.token, vec![&f.e, f.agent.clone(), f.evaluator.clone(), third.clone()]);
    f.policy.install(&f.params(), &rule, &f.account);
    let signers = vec![&f.e, f.evaluator.clone(), third];
    f.policy.enforce(&f.transfer(USDC), &signers, &rule, &f.account);
}

/// Known limit: a price dated after the ledger's own time counts as fresh.
/// The policy trusts the oracle the operator chose for the timestamp as it
/// does for the price.
#[test]
fn accepts_a_price_dated_after_the_ledger_time() {
    let f = setup();
    f.install();
    f.oracle.set(&Some(PriceData { price: ONE_USD_PRICE, timestamp: NOW + 86_400 }));
    f.policy.enforce(&f.transfer(USDC), &f.both(), &f.rule, &f.account);
}

#[test]
fn rejects_a_negative_price() {
    let f = setup();
    f.install();
    f.oracle.set(&Some(PriceData { price: -ONE_USD_PRICE, timestamp: NOW }));
    assert_err!(
        f.policy.try_enforce(&f.transfer(USDC), &f.both(), &f.rule, &f.account),
        KypPolicyError::PriceUnavailable
    );
}

/// The cap is per payment, not per period: the same capped payment passes
/// again and again. Nothing in `enforce` remembers what was already paid.
#[test]
fn the_cap_does_not_add_up_across_payments() {
    let f = setup();
    f.install();
    for _ in 0..3 {
        f.policy.enforce(&f.transfer(5 * USDC), &f.both(), &f.rule, &f.account);
    }
}

#[test]
fn set_cap_and_uninstall_require_the_smart_account_auth() {
    let f = setup();
    f.install();
    f.e.set_auths(&[]);
    assert!(f.policy.try_set_cap(&(100 * CAP_5_USD), &f.rule, &f.account).is_err());
    assert!(f.policy.try_uninstall(&f.rule, &f.account).is_err());
    assert_eq!(f.policy.get_config(&f.rule.id, &f.account).cap_usd, CAP_5_USD);
}

// ---------- install, set_cap, uninstall ----------

#[test]
fn install_stores_config() {
    let f = setup();
    f.install();
    assert_eq!(f.policy.get_config(&f.rule.id, &f.account), f.params());
}

#[test]
fn install_rejects_evaluator_outside_the_rule() {
    let f = setup();
    let mut params = f.params();
    params.evaluator = Signer::Delegated(Address::generate(&f.e));
    assert_err!(
        f.policy.try_install(&params, &f.rule, &f.account),
        KypPolicyError::EvaluatorNotInRule
    );
}

#[test]
fn install_rejects_default_rule() {
    let f = setup();
    let mut rule = f.rule.clone();
    rule.context_type = ContextRuleType::Default;
    assert_err!(
        f.policy.try_install(&f.params(), &rule, &f.account),
        KypPolicyError::OnlyCallContractAllowed
    );
}

#[test]
fn install_rejects_bad_params_and_double_install() {
    let f = setup();
    let mut params = f.params();
    params.cap_usd = 0;
    assert_err!(f.policy.try_install(&params, &f.rule, &f.account), KypPolicyError::InvalidParams);
    let mut params = f.params();
    params.max_price_age = 0;
    assert_err!(f.policy.try_install(&params, &f.rule, &f.account), KypPolicyError::InvalidParams);

    f.install();
    assert_err!(
        f.policy.try_install(&f.params(), &f.rule, &f.account),
        KypPolicyError::AlreadyInstalled
    );
}

#[test]
fn set_cap_takes_effect() {
    let f = setup();
    f.install();
    f.policy.set_cap(&(2 * 10_000_000), &f.rule, &f.account);
    assert_err!(
        f.policy.try_enforce(&f.transfer(3 * USDC), &f.both(), &f.rule, &f.account),
        KypPolicyError::CapExceeded
    );
    f.policy.enforce(&f.transfer(2 * USDC), &f.both(), &f.rule, &f.account);
}

#[test]
fn uninstall_removes_config() {
    let f = setup();
    f.install();
    f.policy.uninstall(&f.rule, &f.account);
    assert_err!(
        f.policy.try_enforce(&f.transfer(USDC), &f.both(), &f.rule, &f.account),
        KypPolicyError::NotInstalled
    );
    assert_err!(f.policy.try_uninstall(&f.rule, &f.account), KypPolicyError::NotInstalled);
}

#[test]
fn accounts_do_not_share_config() {
    let f = setup();
    f.install();
    let other = Address::generate(&f.e);
    assert_err!(
        f.policy.try_enforce(&f.transfer(USDC), &f.both(), &f.rule, &other),
        KypPolicyError::NotInstalled
    );
}
