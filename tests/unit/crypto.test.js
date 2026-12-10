import { describe, it, expect } from 'vitest'
import {
  base64UrlEncode,
  base64UrlDecode,
  decodeJwsPayload,
  deriveMLKEMKeyPair,
  ed25519PrivateKeyToX25519,
  ed25519PublicKeyToX25519,
  encryptJWE,
  decryptJWE,
  generateKeyPair,
  toHex,
} from '../../src/services/crypto'
import { sha256 } from '@noble/hashes/sha2.js'

describe('base64Url encode/decode', () => {
  it('round-trips small buffers', () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 251, 255])
    const enc = base64UrlEncode(bytes)
    expect(enc).not.toContain('+')
    expect(enc).not.toContain('/')
    expect(enc).not.toContain('=')
    expect(base64UrlDecode(enc)).toEqual(bytes)
  })

  it('handles large buffers without throwing (regression: spread overflow)', () => {
    // > 64KB to exceed the old String.fromCharCode(...spread) call-stack limit
    const bytes = new Uint8Array(70000)
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = (i * 31) % 256
    }
    let enc = ''
    expect(() => { enc = base64UrlEncode(bytes) }).not.toThrow()
    expect(base64UrlDecode(enc)).toEqual(bytes)
  })
})

describe('decodeJwsPayload', () => {
  it('recovers the data string embedded in a JWS payload', () => {
    const payload = '{"subject":"hi","body":"there"}'
    const token = `${base64UrlEncode(new TextEncoder().encode('{"alg":"EdDSA"}'))}.${base64UrlEncode(new TextEncoder().encode(payload))}.abc`
    expect(decodeJwsPayload(token)).toBe(payload)
  })

  it('returns empty string for malformed tokens', () => {
    expect(decodeJwsPayload('')).toBe('')
    expect(decodeJwsPayload('no-dots-here')).toBe('')
    expect(decodeJwsPayload('a.b')).toBe('')
    expect(decodeJwsPayload(undefined)).toBe('')
  })
})

describe('post-quantum JWE v2', () => {
  it('derives the same ML-KEM-768 key as fm-go and fm-android', () => {
    // Golden vector shared with fm-android/app/src/test/resources/crypto-vectors.json.
    const seed = new Uint8Array(32).fill(0x66)
    const { publicKey } = deriveMLKEMKeyPair(seed)
    expect(publicKey.length).toBe(1184)
    expect(toHex(sha256(publicKey))).toBe(
      '249fd75df7eab44370b1c764ad7250dc3f67aa480461280a3fabe1c43e15f46b',
    )
  })

  it('round-trips through the hybrid v2 container', async () => {
    const recipient = await generateKeyPair()
    const kem = deriveMLKEMKeyPair(recipient.privateKey)
    const xPublic = ed25519PublicKeyToX25519(recipient.publicKey)
    const xPrivate = ed25519PrivateKeyToX25519(recipient.privateKey)
    const plaintext = new TextEncoder().encode('post-quantum hello')

    const token = await encryptJWE(plaintext, xPublic, kem.publicKey)
    const container = JSON.parse(new TextDecoder().decode(base64UrlDecode(token)))
    expect(container.v).toBe(2)
    expect(container.alg).toBe('X25519-MLKEM768-ChaCha20Poly1305')
    expect(container.mlkem_ciphertext).toBeTruthy()

    const decrypted = await decryptJWE(token, xPrivate, {
      mlkemSecretKey: kem.secretKey,
      mlkemPublicKey: kem.publicKey,
      x25519PublicKey: xPublic,
    })
    expect(new TextDecoder().decode(decrypted)).toBe('post-quantum hello')
  })

  it('keeps the legacy v1 format for peers without an ML-KEM key', async () => {
    const recipient = await generateKeyPair()
    const xPublic = ed25519PublicKeyToX25519(recipient.publicKey)
    const xPrivate = ed25519PrivateKeyToX25519(recipient.privateKey)
    const token = await encryptJWE(new TextEncoder().encode('legacy'), xPublic)
    const container = JSON.parse(new TextDecoder().decode(base64UrlDecode(token)))
    expect(container.v).toBeUndefined()
    const decrypted = await decryptJWE(token, xPrivate)
    expect(new TextDecoder().decode(decrypted)).toBe('legacy')
  })
})
