import Foundation
import Testing
@testable import YorozuWire

struct MLKEMTests {
    struct ACVP: Decodable {
        struct KeyGen: Decodable { let tcId: Int; let d, z, ek, dk: String }
        struct Encapsulation: Decodable { let tcId: Int; let ek, m, c, k: String }
        struct Decapsulation: Decodable { let tcId: Int; let dk, c, k: String }
        let keyGen: [KeyGen]
        let encapsulation: [Encapsulation]
        let decapsulation: [Decapsulation]
    }

    let acvp = try! PQFixture.json("mlkem768-acvp", as: ACVP.self)

    @Test func everyBackendDerivesTheACVPKeysFromTheSeed() throws {
        #expect(acvp.keyGen.count == 10)
        for (name, kem) in PQFixture.backends {
            for test in acvp.keyGen {
                let pair = try kem.generate(seed: Data(hex: test.d) + Data(hex: test.z))
                #expect(pair.encapsulationKey == (try Data(hex: test.ek)), "\(name) keyGen \(test.tcId)")
                if let native = pair.decapsulationKey as? NativeDecapsulationKey {
                    #expect(Data(native.bytes) == (try Data(hex: test.dk)), "\(name) keyGen dk \(test.tcId)")
                }
            }
        }
    }

    @Test func mlkemNativeEncapsulatesTheACVPVectorsWithExplicitM() throws {
        #expect(acvp.encapsulation.count == 10)
        for test in acvp.encapsulation {
            let (c, k) = try NativeMLKEM768Backend().encapsulate(Data(hex: test.ek), m: Data(hex: test.m))
            #expect(c == (try Data(hex: test.c)), "encapsulation \(test.tcId)")
            #expect(k == (try Data(hex: test.k)), "encapsulation \(test.tcId)")
        }
    }

    @Test func mlkemNativeDecapsulatesTheACVPVectorsIncludingImplicitRejection() throws {
        #expect(acvp.decapsulation.count == 10)
        for test in acvp.decapsulation {
            let key = try NativeDecapsulationKey(Data(hex: test.dk))
            #expect(try key.decapsulate(Data(hex: test.c)) == (try Data(hex: test.k)), "decapsulation \(test.tcId)")
        }
    }

    @Test func cryptoKitCannotEncapsulateWithAnExplicitM() throws {
        guard #available(iOS 26, macOS 26, *) else { return }
        let test = try #require(acvp.encapsulation.first)
        #expect(throws: Wire.Failure.kem) { try CryptoKitMLKEM768Backend().encapsulate(Data(hex: test.ek), m: Data(hex: test.m)) }
    }

    @Test func cryptoKitDecapsulatesLikeTheACVPKeysIncludingImplicitRejection() throws {
        guard #available(iOS 26, macOS 26, *) else { return }
        let cryptoKit = CryptoKitMLKEM768Backend()
        let native = NativeMLKEM768Backend()
        for (test, encapsulation) in zip(acvp.keyGen, acvp.encapsulation) {
            let pair = try cryptoKit.generate(seed: Data(hex: test.d) + Data(hex: test.z))
            let reference = try NativeDecapsulationKey(Data(hex: test.dk))
            let (c, k) = try native.encapsulate(pair.encapsulationKey, m: Data(hex: encapsulation.m))
            #expect(try pair.decapsulationKey.decapsulate(c) == k, "keyGen \(test.tcId)")
            var tampered = c
            tampered[tampered.startIndex + test.tcId] ^= 0x01
            let rejected = try reference.decapsulate(tampered)
            #expect(rejected != k, "keyGen \(test.tcId)")
            #expect(try pair.decapsulationKey.decapsulate(tampered) == rejected, "keyGen \(test.tcId)")
        }
    }

    @Test func everyBackendRoundTripsWithFreshKeys() throws {
        for (name, kem) in PQFixture.backends {
            var keys: Set<Data> = []
            for _ in 0..<8 {
                let pair = try kem.generate(seed: nil)
                keys.insert(pair.encapsulationKey)
                for encapsulator in PQFixture.backends {
                    let (c, k) = try encapsulator.kem.encapsulate(pair.encapsulationKey, m: nil)
                    #expect(c.count == MLKEM.ciphertextBytes && k.count == 32)
                    #expect(try pair.decapsulationKey.decapsulate(c) == k, "\(name) keys, \(encapsulator.name) encapsulation")
                }
            }
            #expect(keys.count == 8, "\(name)")
        }
    }

    @Test func badSizesAndAWipedKeyFailWithTheKemError() throws {
        for (_, kem) in PQFixture.backends {
            #expect(throws: Wire.Failure.kem) { try kem.generate(seed: Data(count: 63)) }
            #expect(throws: Wire.Failure.kem) { try kem.encapsulate(Data(count: MLKEM.encapsulationKeyBytes - 1), m: nil) }
            let pair = try kem.generate(seed: nil)
            #expect(throws: Wire.Failure.kem) { try pair.decapsulationKey.decapsulate(Data(count: MLKEM.ciphertextBytes + 1)) }
        }
        let native = try #require(try NativeMLKEM768Backend().generate(seed: nil).decapsulationKey as? NativeDecapsulationKey)
        native.wipe()
        #expect(native.bytes.allSatisfy { $0 == 0 })
        #expect(throws: Wire.Failure.kem) { try native.decapsulate(Data(count: MLKEM.ciphertextBytes)) }
    }
}
