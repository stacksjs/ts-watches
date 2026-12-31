import { describe, expect, test } from 'bun:test'
import { BASE_TYPES, MESG_NUM } from '../src/fit/constants'
import { FitDecoder } from '../src/fit/decoder'
import { FitParser } from '../src/fit/parser'

function buildFitFile(records: Buffer[]): Buffer {
  const data = Buffer.concat(records)
  const header = Buffer.alloc(14)
  header.writeUInt8(14, 0)
  header.writeUInt8(0x20, 1) // protocol 2.0
  header.writeUInt16LE(2100, 2)
  header.writeUInt32LE(data.length, 4)
  header.write('.FIT', 8, 'ascii')
  header.writeUInt16LE(0, 12)
  const crc = Buffer.alloc(2)
  return Buffer.concat([header, data, crc])
}

describe('FIT binary parser regressions', () => {
  test('advances past developer field bytes so subsequent records stay aligned', () => {
    // Definition for local msg 0 (RECORD, msg 20) with 2 standard fields + 1 developer field (4 bytes).
    const def = Buffer.from([
      0x40 | 0x20 | 0x00, // definition + developer data flag + local 0
      0x00, // reserved
      0x00, // little-endian
      20, 0, // globalMsgNum = RECORD (20)
      2, // 2 standard fields
      253, 4, BASE_TYPES.UINT32, // timestamp (4 bytes)
      3, 1, BASE_TYPES.UINT8, // heart_rate (1 byte)
      1, // 1 developer field
      0, 4, 0, // field_num=0, size=4, dev_data_index=0
    ])
    const data1 = Buffer.alloc(1 + 4 + 1 + 4)
    data1.writeUInt8(0x00, 0)
    data1.writeUInt32LE(1_000_000_000, 1)
    data1.writeUInt8(152, 5)
    data1.writeUInt32LE(0x11223344, 6) // 4-byte Stryd/Connect IQ dev payload

    const data2 = Buffer.alloc(1 + 4 + 1 + 4)
    data2.writeUInt8(0x00, 0)
    data2.writeUInt32LE(1_000_000_005, 1)
    data2.writeUInt8(158, 5)
    data2.writeUInt32LE(0x55667788, 6)

    const fit = buildFitFile([def, data1, data2])
    const parsed = new FitParser(fit).parse()
    expect(parsed.messages).toHaveLength(2)
    expect(parsed.messages[0].globalMsgNum).toBe(MESG_NUM.RECORD)
    expect(parsed.messages[0].fields[253]).toBe(1_000_000_000)
    expect(parsed.messages[0].fields[3]).toBe(152)
    expect(parsed.messages[1].fields[253]).toBe(1_000_000_005)
    expect(parsed.messages[1].fields[3]).toBe(158)
  })

  test('reconstructs compressed-timestamp headers including 5-bit rollover', () => {
    const defWithTs = Buffer.from([
      0x40, 0x00, 0x00,
      20, 0,
      2,
      253, 4, BASE_TYPES.UINT32,
      3, 1, BASE_TYPES.UINT8,
    ])
    const defNoTs = Buffer.from([
      0x41, 0x00, 0x00,
      20, 0,
      1,
      3, 1, BASE_TYPES.UINT8,
    ])
    // Base timestamp: 0x1000001c (low 5 bits = 28)
    const msg1 = Buffer.alloc(6)
    msg1.writeUInt8(0x00, 0)
    msg1.writeUInt32LE(0x1000001c, 1)
    msg1.writeUInt8(140, 5)

    // Compressed header for local 1, offset 30 (>= 28 -> +2s => 0x1000001e)
    const msg2 = Buffer.from([0x80 | (1 << 5) | 30, 145])
    // Compressed header for local 1, offset 3 (< 30 -> rollover +0x20 => 0x10000023)
    const msg3 = Buffer.from([0x80 | (1 << 5) | 3, 150])

    const parsed = new FitParser(buildFitFile([defWithTs, defNoTs, msg1, msg2, msg3])).parse()
    expect(parsed.messages).toHaveLength(3)
    expect(parsed.messages[0].fields[253]).toBe(0x1000001c)
    expect(parsed.messages[1].fields[253]).toBe(0x1000001e)
    expect(parsed.messages[2].fields[253]).toBe(0x10000023)
  })

  test('decodes ACTIVITY.local_timestamp utcOffsetSeconds and SPORT custom sportName', () => {
    const fileIdDef = Buffer.from([0x40, 0, 0, MESG_NUM.FILE_ID, 0, 1, 0, 1, BASE_TYPES.ENUM])
    const fileIdMsg = Buffer.from([0x00, 4]) // activity

    const sessionDef = Buffer.from([
      0x41, 0, 0, MESG_NUM.SESSION, 0, 3,
      2, 4, BASE_TYPES.UINT32, // start_time
      253, 4, BASE_TYPES.UINT32, // timestamp
      5, 1, BASE_TYPES.ENUM, // sport
    ])
    const sessionMsg = Buffer.alloc(1 + 4 + 4 + 1)
    sessionMsg.writeUInt8(0x01, 0)
    sessionMsg.writeUInt32LE(1_000_000_000, 1)
    sessionMsg.writeUInt32LE(1_000_003_600, 5)
    sessionMsg.writeUInt8(1, 9) // running

    const activityDef = Buffer.from([
      0x42, 0, 0, MESG_NUM.ACTIVITY, 0, 2,
      253, 4, BASE_TYPES.UINT32, // timestamp
      5, 4, BASE_TYPES.UINT32, // local_timestamp
    ])
    const activityMsg = Buffer.alloc(1 + 4 + 4)
    activityMsg.writeUInt8(0x02, 0)
    activityMsg.writeUInt32LE(1_000_003_600, 1)
    activityMsg.writeUInt32LE(1_000_010_800, 5) // +7200s (UTC+2)

    const sportDef = Buffer.from([
      0x43, 0, 0, MESG_NUM.SPORT, 0, 1,
      3, 12, BASE_TYPES.STRING, // sport name
    ])
    const sportMsg = Buffer.alloc(1 + 12)
    sportMsg.writeUInt8(0x03, 0)
    sportMsg.write('Trail Ultra\0', 1, 'utf8')

    const fit = buildFitFile([fileIdDef, fileIdMsg, sessionDef, sessionMsg, activityDef, activityMsg, sportDef, sportMsg])
    const activity = new FitDecoder(new FitParser(fit).parse()).decodeActivity()
    expect(activity).not.toBeNull()
    expect(activity?.utcOffsetSeconds).toBe(7200)
    expect(activity?.sportName).toBe('Trail Ultra')
  })
})
