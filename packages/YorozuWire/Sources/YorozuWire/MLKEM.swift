import CMLKEMNative
import CryptoKit
import Foundation

enum MLKEM {
    static let encapsulationKeyBytes = 1184
    static let decapsulationKeyBytes = 2400
    static let ciphertextBytes = 1088
    static let seedBytes = 64
    static let messageBytes = 32

    static var platform: any MLKEM768Backend {
        if #available(iOS 26, macOS 26, *) { return CryptoKitMLKEM768Backend() }
        return NativeMLKEM768Backend()
    }
}

protocol MLKEMDecapsulationKey: AnyObject {
    func decapsulate(_ ciphertext: Data) throws -> Data
    func wipe()
}

struct MLKEMKeyPair {
    let encapsulationKey: Data
    let decapsulationKey: any MLKEMDecapsulationKey
}

protocol MLKEM768Backend: Sendable {
    func generate(seed: Data?) throws -> MLKEMKeyPair
    func encapsulate(_ encapsulationKey: Data, m: Data?) throws -> (ciphertext: Data, sharedSecret: Data)
}

struct NativeMLKEM768Backend: MLKEM768Backend {
    func generate(seed: Data?) throws -> MLKEMKeyPair {
        var ek = [UInt8](repeating: 0, count: MLKEM.encapsulationKeyBytes)
        let dk = NativeDecapsulationKey()
        let status: Int32
        if let seed {
            guard seed.count == MLKEM.seedBytes else { throw Wire.Failure.kem }
            status = seed.withUnsafeBytes { yorozu_mlkem768_keypair_derand(&ek, dk.bytes.baseAddress, $0.bindMemory(to: UInt8.self).baseAddress) }
        } else {
            status = yorozu_mlkem768_keypair(&ek, dk.bytes.baseAddress)
        }
        guard status == 0 else { throw Wire.Failure.kem }
        return MLKEMKeyPair(encapsulationKey: Data(ek), decapsulationKey: dk)
    }

    func encapsulate(_ encapsulationKey: Data, m: Data?) throws -> (ciphertext: Data, sharedSecret: Data) {
        guard encapsulationKey.count == MLKEM.encapsulationKeyBytes, m.map({ $0.count == MLKEM.messageBytes }) ?? true else {
            throw Wire.Failure.kem
        }
        var ct = [UInt8](repeating: 0, count: MLKEM.ciphertextBytes)
        var ss = [UInt8](repeating: 0, count: 32)
        let status = encapsulationKey.withUnsafeBytes { ek in
            let ek = ek.bindMemory(to: UInt8.self).baseAddress
            guard let m else { return yorozu_mlkem768_enc(&ct, &ss, ek) }
            return m.withUnsafeBytes { yorozu_mlkem768_enc_derand(&ct, &ss, ek, $0.bindMemory(to: UInt8.self).baseAddress) }
        }
        guard status == 0 else { throw Wire.Failure.kem }
        return (Data(ct), Data(ss))
    }
}

final class NativeDecapsulationKey: MLKEMDecapsulationKey {
    let bytes = UnsafeMutableBufferPointer<UInt8>.allocate(capacity: MLKEM.decapsulationKeyBytes)

    init() { bytes.initialize(repeating: 0) }

    init(_ raw: Data) throws {
        guard raw.count == MLKEM.decapsulationKeyBytes else { throw Wire.Failure.kem }
        _ = bytes.initialize(from: raw)
    }

    deinit {
        wipe()
        bytes.deallocate()
    }

    func wipe() { yorozu_mlkem768_wipe(bytes.baseAddress, bytes.count) }

    func decapsulate(_ ciphertext: Data) throws -> Data {
        guard ciphertext.count == MLKEM.ciphertextBytes else { throw Wire.Failure.kem }
        var ss = [UInt8](repeating: 0, count: 32)
        let status = ciphertext.withUnsafeBytes { yorozu_mlkem768_dec(&ss, $0.bindMemory(to: UInt8.self).baseAddress, bytes.baseAddress) }
        guard status == 0 else { throw Wire.Failure.kem }
        return Data(ss)
    }
}

@available(iOS 26, macOS 26, *)
struct CryptoKitMLKEM768Backend: MLKEM768Backend {
    func generate(seed: Data?) throws -> MLKEMKeyPair {
        do {
            let key = try seed.map { try MLKEM768.PrivateKey(seedRepresentation: $0, publicKey: nil) } ?? MLKEM768.PrivateKey.generate()
            return MLKEMKeyPair(encapsulationKey: key.publicKey.rawRepresentation, decapsulationKey: CryptoKitDecapsulationKey(key))
        } catch {
            throw Wire.Failure.kem
        }
    }

    func encapsulate(_ encapsulationKey: Data, m: Data?) throws -> (ciphertext: Data, sharedSecret: Data) {
        guard m == nil else { throw Wire.Failure.kem }
        do {
            let result = try MLKEM768.PublicKey(rawRepresentation: encapsulationKey).encapsulate()
            return (result.encapsulated, result.sharedSecret.withUnsafeBytes { Data($0) })
        } catch {
            throw Wire.Failure.kem
        }
    }
}

@available(iOS 26, macOS 26, *)
final class CryptoKitDecapsulationKey: MLKEMDecapsulationKey {
    private var key: MLKEM768.PrivateKey?

    init(_ key: MLKEM768.PrivateKey) { self.key = key }

    func wipe() { key = nil }

    func decapsulate(_ ciphertext: Data) throws -> Data {
        guard let key, ciphertext.count == MLKEM.ciphertextBytes else { throw Wire.Failure.kem }
        do {
            return try key.decapsulate(ciphertext).withUnsafeBytes { Data($0) }
        } catch {
            throw Wire.Failure.kem
        }
    }
}
