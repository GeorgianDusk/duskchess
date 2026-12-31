use dusk_bytes::Serializable;
use dusk_core::{
    abi::ContractId,
    signatures::bls::{PublicKey, SecretKey},
};
use escrow_types::*;
use sha2::{Digest, Sha256};

fn key(n: u8) -> SecretKey {
    let mut b = [0; 32];
    b[0] = n;
    SecretKey::from_bytes(&b).unwrap()
}

#[test]
fn golden_vectors() {
    let sk = key(5);
    let pk = PublicKey::from(&sk);
    let white = PublicKey::from(&key(2));
    let black = PublicKey::from(&key(3));
    let cid = ContractId::from_bytes([0xce; 32]);
    for (key, expected) in [
        (
            pk,
            "mS1dNRvQS81AJyLWxavvKPkaBMNb38iVqYnAPASANGR1sSWAty97q28pzEhLcqTRQppC8JyFDL71bg3gbAboT35SaH5bgHjMyGziwBYarYpDFVWCcijN9pUrvwcYpYLfNHu",
        ),
        (
            white,
            "21fgJjUnU3xLvL2GHfMZbiqeGudgBNKt9pEfuroZ78hfoyFEYBA5hGKhEjUeqT7N3ggNQ5gn7yM1ZGqtbm27hMxFc2o4on8wnhmu93tXNJf1Sk2zxh8uF2FQgMLZsKAHn9Y6",
        ),
        (
            black,
            "pGZyfpkeZmUfVRDQocDpP9UaGavrFyVrCNWZugtEhd7sVCy3YamN6Z6U7WqATrzzAG9S68wpRnFAoXR7uA9oorP7JAjvTZiojQiVpBX9vJx3B9cRmQPY6NNWRQebSiQFPh7",
        ),
    ] {
        assert_eq!(bs58::encode(key.to_bytes()).into_string(), expected);
    }
    let fields = AttestationFields {
        chain_id: 2,
        contract_id: &cid,
        match_id: &[0x11; 32],
        white: &white,
        black: &black,
        stake_per_player: 1_000_000_000,
        game_hash: &[0x22; 32],
    };
    for (msg, domain, outcome, digest, signature) in [
        (
            fields.settle_message(Outcome::WhiteWin),
            b"DUSKCHESS_ESCROW_V1",
            1,
            "64eac112ca30b391080d2a4cc7272a113e5cdb93ac91941a37ea18b94fcf3dd3",
            "825b1445e657565d08531ef89187ab22cc34c264139f5b5ed237f5c2124908391b49f2be1c32371a7ac1528e5d1dd201",
        ),
        (
            fields.verification_message(),
            b"DUSKCHESS_VERIFY_V1",
            0,
            "3456f24c6d31f48daef784b74bea1568e3e5d9a0355be756e11296e7b865b67c",
            "816beb864fb613d8a28898b02814afb293c3d6a9bc6856627392ce427a8cac52ef6af8b798e8e2d1cc30915717bf2548",
        ),
    ] {
        let mut expected = [0; 317];
        expected[..19].copy_from_slice(domain);
        expected[19] = 2;
        expected[20..52].fill(0xce);
        expected[52..84].fill(0x11);
        expected[84..180].copy_from_slice(&white.to_bytes());
        expected[180..276].copy_from_slice(&black.to_bytes());
        expected[276..284].copy_from_slice(&1_000_000_000_u64.to_le_bytes());
        expected[284] = outcome;
        expected[285..].fill(0x22);
        assert_eq!(msg, expected);
        assert_eq!(hex::encode(Sha256::digest(&msg)), digest);
        let sig = sk.sign(&msg);
        assert_eq!(hex::encode(sig.to_bytes()), signature);
        pk.verify(&sig, &msg).unwrap();
        if outcome == 1 {
            assert_eq!(
                bs58::encode(sig.to_bytes()).into_string(),
                "5nLtYqdhZGnRUPotWV2qrqPiGdHVHmVdQXnADPrA2kLSqsqUYuDVJTBcg2vRNij7Qt"
            );
        }
    }
    let preimage = match_id_preimage(&cid, &white, &[0x33; 32]);
    assert_eq!(preimage.len(), 178);
    assert_eq!(
        hex::encode(Sha256::digest(preimage)),
        "09f0af4f03b7558bb41bab053cc5c3bd3043af7846d55612b7fc8e6da8752620"
    );
}

#[test]
fn every_field_is_bound_in_both_domains() {
    let white = PublicKey::from(&key(2));
    let black = PublicKey::from(&key(3));
    let cid = ContractId::from_bytes([0xce; 32]);
    let other = ContractId::from_bytes([0xca; 32]);
    let fields = AttestationFields {
        chain_id: 2,
        contract_id: &cid,
        match_id: &[0x11; 32],
        white: &white,
        black: &black,
        stake_per_player: DEFAULT_STAKE_LUX,
        game_hash: &[0x22; 32],
    };
    for changed in [
        AttestationFields {
            chain_id: 3,
            ..fields
        },
        AttestationFields {
            contract_id: &other,
            ..fields
        },
        AttestationFields {
            match_id: &[0x12; 32],
            ..fields
        },
        AttestationFields {
            white: &black,
            ..fields
        },
        AttestationFields {
            black: &white,
            ..fields
        },
        AttestationFields {
            stake_per_player: 1,
            ..fields
        },
        AttestationFields {
            game_hash: &[0x23; 32],
            ..fields
        },
    ] {
        assert_ne!(
            fields.verification_message(),
            changed.verification_message()
        );
        assert_ne!(
            fields.settle_message(Outcome::Draw),
            changed.settle_message(Outcome::Draw)
        );
    }
    for (i, result) in [
        Outcome::WhiteWin,
        Outcome::BlackWin,
        Outcome::Draw,
        Outcome::Void,
    ]
    .into_iter()
    .enumerate()
    {
        let mut expected = fields.verification_message();
        expected[..19].copy_from_slice(b"DUSKCHESS_ESCROW_V1");
        expected[284] = i as u8 + 1;
        assert_eq!(fields.settle_message(result), expected);
    }
    let id = match_id_preimage(&cid, &white, &[0; 32]);
    for m in [
        match_id_preimage(&other, &white, &[0; 32]),
        match_id_preimage(&cid, &black, &[0; 32]),
        match_id_preimage(&cid, &white, &[1; 32]),
    ] {
        assert_ne!(id, m);
    }
}
