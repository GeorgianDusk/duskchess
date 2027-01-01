use dusk_bytes::Serializable;
use dusk_core::abi::ContractId;
use dusk_core::signatures::bls::{PublicKey, SecretKey};
use escrow_1v1::{
    ATTESTATION_LEN, ATTESTATION_VERSION, AttestationFields, MATCH_ID_DOMAIN,
    MATCH_ID_PREIMAGE_LEN, Outcome, SCHEME_BLS12_381, SETTLE_DOMAIN, VERIFY_DOMAIN,
    canonical_pk_bytes, match_id_preimage,
};
use sha2::{Digest, Sha256};

fn sk(seed: u8) -> SecretKey {
    let mut b = [0u8; 32];
    b[0] = seed;
    SecretKey::from_bytes(&b).unwrap()
}

fn pk(seed: u8) -> PublicKey {
    PublicKey::from(&sk(seed))
}

#[test]
fn golden_v2_vectors_pin_exact_byte_offsets_digests_and_signatures() {
    let ref_sk = sk(5);
    let ref_pk = PublicKey::from(&ref_sk);
    let pa = canonical_pk_bytes(&pk(2)).unwrap();
    let pb = canonical_pk_bytes(&pk(3)).unwrap();
    let app_id = [0xaa; 32];
    let contract_id = ContractId::from_bytes([0xce; 32]);
    let match_id = [0x11; 32];
    let transcript = [0x22; 32];
    let stake: u64 = 1_000_000_000;

    let fields = AttestationFields {
        scheme: SCHEME_BLS12_381,
        version: ATTESTATION_VERSION,
        chain_id: 2,
        app_id: &app_id,
        contract_id: &contract_id,
        match_id: &match_id,
        player_a: &pa,
        player_b: &pb,
        stake_per_player: stake,
        transcript_hash: &transcript,
    };

    for (msg, domain, outcome_byte, expected_digest, expected_sig) in [
        (
            fields.settle_message(Outcome::AWins),
            SETTLE_DOMAIN,
            1u8,
            "8e1f5f0ecdde61f8a0bf761f228ea342ad44b9de7a5f130f1a814b74b533be26",
            "b7762230f25e8d66ddd654a4e2ec0f305080b544772acf914bfe30265da8b7f291314a7cd2bfe41ff9694789001a6d1b",
        ),
        (
            fields.verification_message(),
            VERIFY_DOMAIN,
            0u8,
            "a55cd023e568ee77a280a28bb25327098dd9e1af3c70758c11e84f41dcdf47f7",
            "83a05e66ba7ed03dabd66bd220dfce92d1084b91e328e44176011e46c67a0d5f318af08ffe9bc230f4142a40cb546ffe",
        ),
    ] {
        // Independently assemble every byte offset of the 352-byte V2 attestation layout.
        let mut expected = [0u8; ATTESTATION_LEN];
        expected[0..20].copy_from_slice(domain);
        expected[20] = SCHEME_BLS12_381;
        expected[21] = ATTESTATION_VERSION;
        expected[22] = 2; // chain_id
        expected[23..55].copy_from_slice(&app_id);
        expected[55..87].copy_from_slice(contract_id.as_bytes());
        expected[87..119].copy_from_slice(&match_id);
        expected[119..215].copy_from_slice(&pa);
        expected[215..311].copy_from_slice(&pb);
        expected[311..319].copy_from_slice(&stake.to_le_bytes());
        expected[319] = outcome_byte;
        expected[320..352].copy_from_slice(&transcript);
        assert_eq!(msg.as_slice(), &expected);
        assert_eq!(hex::encode(Sha256::digest(&msg)), expected_digest);

        let sig = ref_sk.sign(&msg);
        assert_eq!(hex::encode(sig.to_bytes()), expected_sig);
        ref_pk.verify(&sig, &msg).unwrap();
    }

    let salt = [0x33; 32];
    let preimage = match_id_preimage(2, &app_id, &contract_id, &pa, &salt);
    let mut expected_pre = [0u8; MATCH_ID_PREIMAGE_LEN];
    expected_pre[0..19].copy_from_slice(MATCH_ID_DOMAIN);
    expected_pre[19] = 2; // chain_id
    expected_pre[20..52].copy_from_slice(&app_id);
    expected_pre[52..84].copy_from_slice(contract_id.as_bytes());
    expected_pre[84..180].copy_from_slice(&pa);
    expected_pre[180..212].copy_from_slice(&salt);
    assert_eq!(preimage.as_slice(), &expected_pre);
    assert_eq!(
        hex::encode(Sha256::digest(&preimage)),
        "68d4baf851f70a50a4f1e11a35d3e24d865c804186312e9176975015f7cf470f"
    );
}

#[test]
fn every_field_and_outcome_is_bound_in_both_domains() {
    let pa = canonical_pk_bytes(&pk(2)).unwrap();
    let pb = canonical_pk_bytes(&pk(3)).unwrap();
    let app_a = [0xaa; 32];
    let app_b = [0xbb; 32];
    let cid = ContractId::from_bytes([0xce; 32]);
    let other_cid = ContractId::from_bytes([0xca; 32]);
    let match_id = [0x11; 32];
    let other_match_id = [0x12; 32];
    let transcript = [0x22; 32];
    let other_transcript = [0x23; 32];

    let base = AttestationFields {
        scheme: SCHEME_BLS12_381,
        version: ATTESTATION_VERSION,
        chain_id: 2,
        app_id: &app_a,
        contract_id: &cid,
        match_id: &match_id,
        player_a: &pa,
        player_b: &pb,
        stake_per_player: 1_000_000_000,
        transcript_hash: &transcript,
    };

    for changed in [
        AttestationFields { scheme: 2, ..base },
        AttestationFields { version: 3, ..base },
        AttestationFields {
            chain_id: 1,
            ..base
        },
        AttestationFields {
            app_id: &app_b,
            ..base
        },
        AttestationFields {
            contract_id: &other_cid,
            ..base
        },
        AttestationFields {
            match_id: &other_match_id,
            ..base
        },
        AttestationFields {
            player_a: &pb,
            ..base
        },
        AttestationFields {
            player_b: &pa,
            ..base
        },
        AttestationFields {
            stake_per_player: 1_000_000_001,
            ..base
        },
        AttestationFields {
            transcript_hash: &other_transcript,
            ..base
        },
    ] {
        assert_ne!(base.verification_message(), changed.verification_message());
        assert_ne!(
            base.settle_message(Outcome::Draw),
            changed.settle_message(Outcome::Draw)
        );
    }

    for (i, outcome) in [Outcome::AWins, Outcome::BWins, Outcome::Draw, Outcome::Void]
        .into_iter()
        .enumerate()
    {
        let mut expected = base.verification_message();
        expected[0..20].copy_from_slice(SETTLE_DOMAIN);
        expected[319] = (i as u8) + 1;
        assert_eq!(base.settle_message(outcome), expected);
    }

    let base_id = match_id_preimage(2, &app_a, &cid, &pa, &[0x33; 32]);
    for changed in [
        match_id_preimage(1, &app_a, &cid, &pa, &[0x33; 32]),
        match_id_preimage(2, &app_b, &cid, &pa, &[0x33; 32]),
        match_id_preimage(2, &app_a, &other_cid, &pa, &[0x33; 32]),
        match_id_preimage(2, &app_a, &cid, &pb, &[0x33; 32]),
        match_id_preimage(2, &app_a, &cid, &pa, &[0x34; 32]),
    ] {
        assert_ne!(base_id, changed);
    }
}

#[test]
fn canonical_pk_bytes_accepts_valid_keys_and_rejects_identity_and_non_canonical_flags() {
    let valid = pk(2);
    assert_eq!(canonical_pk_bytes(&valid), Some(valid.to_bytes()));

    // Identity point must be rejected.
    assert_eq!(canonical_pk_bytes(&PublicKey::default()), None);

    // Non-canonical raw infinity byte must be rejected.
    let mut raw = valid.to_raw_bytes();
    let last = raw.len() - 1;
    for bad_flag in [1u8, 2u8, 0xffu8] {
        raw[last] = bad_flag;
        let malformed = unsafe { PublicKey::from_slice_unchecked(&raw) };
        assert_eq!(canonical_pk_bytes(&malformed), None);
    }
}
