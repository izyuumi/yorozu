use super::{handshake_payload, nonce, signing_public, Session};
use crate::{
    frame::{b64, Frame, PQ_RESPONSE_MIN},
    platform::Platform,
};
use chacha20poly1305::{
    aead::{Aead, Payload},
    ChaCha20Poly1305, KeyInit,
};
use hkdf::Hkdf;
use ml_kem::{
    kem::common::rand_core::{TryCryptoRng, TryRng},
    ml_kem_768::{Ciphertext, DecapsulationKey},
    Decapsulate, Generate, KeyExport,
};
use sha2::{Digest, Sha256};
use std::convert::Infallible;
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::{Zeroize, Zeroizing};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PqError {
    Response,
    Disconnected,
    Authentication,
    Confirmation,
    Timeout,
}

impl std::fmt::Display for PqError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Response => "pq1 handshake: invalid or classical response",
            Self::Disconnected => "pq1 handshake: connection closed before the response",
            Self::Authentication => "pq1 handshake: authentication failed",
            Self::Confirmation => "pq1 handshake: response payload did not confirm pq1",
            Self::Timeout => "pq1 handshake: no response in time",
        })
    }
}

impl std::error::Error for PqError {}

struct PlatformRng<'a>(&'a dyn Platform);

impl TryRng for PlatformRng<'_> {
    type Error = Infallible;

    fn try_next_u32(&mut self) -> Result<u32, Infallible> {
        Ok(u32::from_le_bytes(<[u8; 4]>::generate_from_rng(self)))
    }
    fn try_next_u64(&mut self) -> Result<u64, Infallible> {
        Ok(u64::from_le_bytes(<[u8; 8]>::generate_from_rng(self)))
    }
    fn try_fill_bytes(&mut self, bytes: &mut [u8]) -> Result<(), Infallible> {
        self.0.random_bytes(bytes);
        Ok(())
    }
}
impl TryCryptoRng for PlatformRng<'_> {}

struct SymmetricState {
    hash: [u8; 32],
    ck: Zeroizing<[u8; 32]>,
    key: Zeroizing<[u8; 32]>,
    counter: u64,
}

impl SymmetricState {
    fn new() -> Self {
        let hash = Sha256::digest(b"Noise_IKhfs_25519+MLKEM768_ChaChaPoly_SHA256").into();
        Self {
            hash,
            ck: Zeroizing::new(hash),
            key: Zeroizing::default(),
            counter: 0,
        }
    }
    fn mix_hash(&mut self, bytes: &[u8]) {
        self.hash = Sha256::new()
            .chain_update(self.hash)
            .chain_update(bytes)
            .finalize()
            .into();
    }
    fn derive(&self, input: &[u8]) -> Zeroizing<[u8; 64]> {
        let mut keys = Zeroizing::new([0; 64]);
        Hkdf::<Sha256>::new(Some(self.ck.as_slice()), input)
            .expand(&[], keys.as_mut())
            .expect("two SHA-256 outputs");
        keys
    }
    fn mix_key(&mut self, input: &[u8]) {
        let keys = self.derive(input);
        self.ck.copy_from_slice(&keys[..32]);
        self.key.copy_from_slice(&keys[32..]);
        self.counter = 0;
    }
    fn mix_dh(&mut self, secret: &StaticSecret, public: &PublicKey) -> Result<(), PqError> {
        let shared = secret.diffie_hellman(public);
        if !shared.was_contributory() {
            return Err(PqError::Authentication);
        }
        self.mix_key(shared.as_bytes());
        Ok(())
    }
    fn encrypt(&mut self, bytes: &[u8]) -> Result<Vec<u8>, PqError> {
        let ciphertext = ChaCha20Poly1305::new((&*self.key).into())
            .encrypt(
                (&nonce(self.counter)).into(),
                Payload {
                    msg: bytes,
                    aad: &self.hash,
                },
            )
            .map_err(|_| PqError::Authentication)?;
        self.counter += 1;
        self.mix_hash(&ciphertext);
        Ok(ciphertext)
    }
    fn decrypt(&mut self, bytes: &[u8]) -> Result<Vec<u8>, PqError> {
        let plaintext = ChaCha20Poly1305::new((&*self.key).into())
            .decrypt(
                (&nonce(self.counter)).into(),
                Payload {
                    msg: bytes,
                    aad: &self.hash,
                },
            )
            .map_err(|_| PqError::Authentication)?;
        self.counter += 1;
        self.mix_hash(bytes);
        Ok(plaintext)
    }
}

pub struct PqHandshake {
    state: SymmetricState,
    ephemeral: StaticSecret,
    device: StaticSecret,
    dk: DecapsulationKey,
    sid: [u8; 8],
}

impl PqHandshake {
    pub fn new(
        x: &[u8; 32],
        ed: &[u8; 32],
        host: &[u8; 32],
        room: &str,
        now: u64,
        secret: Option<&str>,
        platform: &dyn Platform,
    ) -> Result<(Self, Frame), PqError> {
        let signing = signing_public(ed);
        let mut state = SymmetricState::new();
        state.mix_hash(format!("yorozu-pq1|{room}|{}", b64(signing)).as_bytes());
        state.mix_hash(host);
        let host = PublicKey::from(*host);
        let device = StaticSecret::from(*x);
        let mut rng = PlatformRng(platform);
        let ephemeral = StaticSecret::from(<[u8; 32]>::generate_from_rng(&mut rng));
        let public = PublicKey::from(&ephemeral);
        let sid: [u8; 8] = std::array::from_fn(|i| public.as_bytes()[i]);
        let mut message = public.as_bytes().to_vec();
        state.mix_hash(&message);
        state.mix_dh(&ephemeral, &host)?;
        let dk = DecapsulationKey::generate_from_rng(&mut rng);
        message.extend(state.encrypt(&dk.encapsulation_key().to_bytes())?);
        message.extend(state.encrypt(PublicKey::from(&device).as_bytes())?);
        state.mix_dh(&device, &host)?;
        message.extend(state.encrypt(handshake_payload(now, secret, x, ed).as_bytes())?);
        Ok((
            Self {
                state,
                ephemeral,
                device,
                dk,
                sid,
            },
            Frame::PqInit { signing, message },
        ))
    }

    pub(crate) fn sid(&self) -> &[u8; 8] {
        &self.sid
    }

    pub fn finish(mut self, frame: &Frame) -> Result<(Session, [u8; 32]), PqError> {
        let Frame::PqResponse { sid, message } = frame else {
            return Err(PqError::Response);
        };
        if sid != &self.sid || !(PQ_RESPONSE_MIN..=65535).contains(&message.len()) {
            return Err(PqError::Response);
        }
        let (remote, rest) = message.split_first_chunk::<32>().ok_or(PqError::Response)?;
        let (encrypted_ct, payload) = rest.split_at_checked(1088 + 16).ok_or(PqError::Response)?;
        self.state.mix_hash(remote);
        let remote = PublicKey::from(*remote);
        self.state.mix_dh(&self.ephemeral, &remote)?;
        let ct = self.state.decrypt(encrypted_ct)?;
        let mut shared = self
            .dk
            .decapsulate(<&Ciphertext>::try_from(ct.as_slice()).map_err(|_| PqError::Response)?);
        drop(self.dk);
        self.state.mix_key(&shared);
        shared.as_mut_slice().zeroize();
        self.state.mix_dh(&self.device, &remote)?;
        if self.state.decrypt(payload)? != br#"{"kex":"pq1"}"# {
            return Err(PqError::Confirmation);
        }
        let keys = self.state.derive(&[]);
        Ok((
            Session::new(
                *sid,
                std::array::from_fn(|i| keys[i]),
                std::array::from_fn(|i| keys[32 + i]),
            ),
            self.state.hash,
        ))
    }
}

#[cfg(test)]
#[path = "../../tests/pq/transcript.rs"]
mod tests;
