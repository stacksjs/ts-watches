import type { FitDeveloperField, FitDefinitionMessage, FitField, FitFileHeader } from '../types'
import {
  FIT_HEADER_SIZE,
  FIT_HEADER_SIZE_LEGACY,
  FIT_SIGNATURE,
  BASE_TYPES,
  FIT_EPOCH,
} from './constants'

export class FitParseError extends Error {
  constructor(message: string, public offset?: number) {
    super(offset !== undefined ? `${message} at offset ${offset}` : message)
    this.name = 'FitParseError'
  }
}

export class FitParser {
  private buffer: Buffer
  private offset = 0
  private currentEndOffset = 0
  private definitions: Map<number, FitDefinitionMessage> = new Map()
  private littleEndian = true
  private lastTimestamp = 0

  constructor(data: Buffer | ArrayBuffer | Uint8Array) {
    if (data instanceof ArrayBuffer) {
      this.buffer = Buffer.from(data)
    }
    else if (data instanceof Uint8Array) {
      this.buffer = Buffer.from(data)
    }
    else {
      this.buffer = data
    }
  }

  parse(): FitParseResult {
    let firstHeader: FitFileHeader | null = null
    const messages: FitMessage[] = []

    while (this.offset + FIT_HEADER_SIZE_LEGACY <= this.buffer.length) {
      const sectionStart = this.offset
      const header = this.parseHeaderAt(sectionStart)
      if (!firstHeader) {
        firstHeader = header
      }
      this.definitions.clear()
      const endOffset = Math.min(sectionStart + header.headerSize + header.dataSize, this.buffer.length)
      this.currentEndOffset = endOffset

      while (this.offset < endOffset) {
        try {
          const message = this.parseRecord()
          if (message) {
            messages.push(message)
          }
        }
        catch (err) {
          if (err instanceof FitParseError) {
            // Skip corrupted record and try to continue
            this.offset++
          }
          else {
            throw err
          }
        }
      }

      // Advance past the 2-byte section CRC to any chained FIT section.
      const nextSection = sectionStart + header.headerSize + header.dataSize + 2
      if (nextSection >= this.buffer.length || nextSection + FIT_HEADER_SIZE_LEGACY > this.buffer.length) {
        break
      }
      // Verify next section has a valid `.FIT` signature before chaining.
      const nextSig = this.buffer.toString('ascii', nextSection + 8, nextSection + 12)
      if (nextSig !== FIT_SIGNATURE) {
        break
      }
      this.offset = nextSection
    }

    if (!firstHeader) {
      throw new FitParseError('File too small to contain FIT header')
    }

    return { header: firstHeader, messages }
  }

  private parseHeaderAt(start: number): FitFileHeader {
    if (this.buffer.length - start < FIT_HEADER_SIZE_LEGACY) {
      throw new FitParseError('File too small to contain FIT header', start)
    }

    const headerSize = this.buffer.readUInt8(start)

    if (headerSize !== FIT_HEADER_SIZE && headerSize !== FIT_HEADER_SIZE_LEGACY) {
      throw new FitParseError(`Invalid header size: ${headerSize}`, start)
    }
    if (start + headerSize > this.buffer.length) {
      throw new FitParseError('Truncated FIT header', start)
    }

    const protocolVersion = this.buffer.readUInt8(start + 1)
    const profileVersion = this.buffer.readUInt16LE(start + 2)
    const dataSize = this.buffer.readUInt32LE(start + 4)
    const dataType = this.buffer.toString('ascii', start + 8, start + 12)

    if (dataType !== FIT_SIGNATURE) {
      throw new FitParseError(`Invalid FIT signature: ${dataType}`, start)
    }

    let crc: number | undefined
    if (headerSize === FIT_HEADER_SIZE) {
      crc = this.buffer.readUInt16LE(start + 12)
    }

    this.offset = start + headerSize

    return {
      headerSize,
      protocolVersion,
      profileVersion,
      dataSize,
      dataType,
      crc,
    }
  }

  private parseRecord(): FitMessage | null {
    if (this.offset >= this.buffer.length) {
      return null
    }

    const recordHeader = this.buffer.readUInt8(this.offset)
    this.offset++

    // Check if this is a compressed timestamp header
    const isCompressedTimestamp = (recordHeader & 0x80) === 0x80

    if (isCompressedTimestamp) {
      const localMsgType = (recordHeader >> 5) & 0x03
      const timeOffset = recordHeader & 0x1f
      return this.parseDataMessage(localMsgType, timeOffset)
    }

    // Normal header
    const isDefinition = (recordHeader & 0x40) === 0x40
    const hasDeveloperData = (recordHeader & 0x20) === 0x20
    const localMsgType = recordHeader & 0x0f

    if (isDefinition) {
      this.parseDefinitionMessage(localMsgType, hasDeveloperData)
      return null
    }

    return this.parseDataMessage(localMsgType)
  }

  private parseDefinitionMessage(localMsgType: number, hasDeveloperData: boolean): void {
    const reserved = this.buffer.readUInt8(this.offset)
    this.offset++

    const arch = this.buffer.readUInt8(this.offset)
    this.offset++
    this.littleEndian = arch === 0

    const globalMsgNum = this.readUInt16()
    const numFields = this.buffer.readUInt8(this.offset)
    this.offset++

    const fields: FitField[] = []
    for (let i = 0; i < numFields; i++) {
      const fieldDefNum = this.buffer.readUInt8(this.offset)
      this.offset++
      const size = this.buffer.readUInt8(this.offset)
      this.offset++
      const baseType = this.buffer.readUInt8(this.offset)
      this.offset++

      fields.push({ fieldDefNum, size, baseType })
    }

    // Read developer field definitions (3 bytes each: field_num, size, dev_data_index)
    // so parseDataMessage advances past developer data bytes cleanly instead of
    // misaligning subsequent records (e.g. Connect IQ, Stryd, HRM-Pro).
    const devFields: FitDeveloperField[] = []
    if (hasDeveloperData) {
      const numDevFields = this.buffer.readUInt8(this.offset)
      this.offset++
      for (let i = 0; i < numDevFields; i++) {
        const fieldNum = this.buffer.readUInt8(this.offset)
        const size = this.buffer.readUInt8(this.offset + 1)
        const devDataIndex = this.buffer.readUInt8(this.offset + 2)
        this.offset += 3
        devFields.push({ fieldNum, size, devDataIndex })
      }
    }

    this.definitions.set(localMsgType, {
      reserved,
      arch: this.littleEndian ? 'little' : 'big',
      globalMsgNum,
      numFields,
      fields,
      devFields,
    })
  }

  private parseDataMessage(localMsgType: number, timeOffset?: number): FitMessage | null {
    const definition = this.definitions.get(localMsgType)
    if (!definition) {
      // Skip unknown message type - estimate size as 1 byte
      return null
    }

    this.littleEndian = definition.arch === 'little'
    const fields: Record<number, unknown> = {}

    if (timeOffset !== undefined && this.lastTimestamp > 0) {
      let timestamp = (this.lastTimestamp & 0xffffffe0) + timeOffset
      if (timeOffset < (this.lastTimestamp & 0x1f)) {
        timestamp += 0x20
      }
      this.lastTimestamp = timestamp
      fields[253] = timestamp
    }

    for (const fieldDef of definition.fields) {
      const value = this.readFieldValue(fieldDef)
      if (value !== null && value !== undefined) {
        fields[fieldDef.fieldDefNum] = value
        if (fieldDef.fieldDefNum === 253 && typeof value === 'number') {
          this.lastTimestamp = value
        }
      }
    }

    if (definition.devFields?.length) {
      for (const devField of definition.devFields) {
        this.offset += devField.size
      }
    }

    return {
      globalMsgNum: definition.globalMsgNum,
      fields,
    }
  }

  private readFieldValue(fieldDef: FitField): unknown {
    const { size, baseType } = fieldDef
    const baseTypeNum = baseType & 0x1f
    const endBound = this.currentEndOffset > 0 ? this.currentEndOffset : this.buffer.length

    if (size < 0 || this.offset + size > endBound) {
      throw new FitParseError(`Truncated FIT field (need ${size} bytes)`, this.offset)
    }

    switch (baseTypeNum) {
      case BASE_TYPES.ENUM:
      case BASE_TYPES.UINT8: {
        if (size === 1) {
          const val = this.buffer.readUInt8(this.offset)
          this.offset++
          return val === 0xff ? null : val
        }
        const arr: number[] = []
        for (let i = 0; i < size; i++) {
          arr.push(this.buffer.readUInt8(this.offset))
          this.offset++
        }
        return arr
      }

      case BASE_TYPES.UINT8Z: {
        if (size === 1) {
          const val = this.buffer.readUInt8(this.offset)
          this.offset++
          return val === 0 ? null : val
        }
        const arr: number[] = []
        for (let i = 0; i < size; i++) {
          arr.push(this.buffer.readUInt8(this.offset))
          this.offset++
        }
        return arr
      }

      case BASE_TYPES.SINT8: {
        if (size === 1) {
          const val = this.buffer.readInt8(this.offset)
          this.offset++
          return val === 0x7f ? null : val
        }
        const arr: number[] = []
        for (let i = 0; i < size; i++) {
          arr.push(this.buffer.readInt8(this.offset))
          this.offset++
        }
        return arr
      }

      case BASE_TYPES.UINT16 & 0x1f: {
        if (size === 2) {
          const val = this.readUInt16()
          return val === 0xffff ? null : val
        }
        if (size % 2 !== 0) {
          this.offset += size
          return null
        }
        const arr: number[] = []
        for (let i = 0; i < size / 2; i++) {
          arr.push(this.readUInt16())
        }
        return arr
      }

      case BASE_TYPES.UINT16Z & 0x1f: {
        if (size === 2) {
          const val = this.readUInt16()
          return val === 0 ? null : val
        }
        if (size % 2 !== 0) {
          this.offset += size
          return null
        }
        const arr: number[] = []
        for (let i = 0; i < size / 2; i++) {
          arr.push(this.readUInt16())
        }
        return arr
      }

      case BASE_TYPES.SINT16 & 0x1f: {
        if (size === 2) {
          const val = this.readInt16()
          return val === 0x7fff ? null : val
        }
        if (size % 2 !== 0) {
          this.offset += size
          return null
        }
        const arr: number[] = []
        for (let i = 0; i < size / 2; i++) {
          arr.push(this.readInt16())
        }
        return arr
      }

      case BASE_TYPES.UINT32 & 0x1f: {
        if (size === 4) {
          const val = this.readUInt32()
          return val === 0xffffffff ? null : val
        }
        if (size % 4 !== 0) {
          this.offset += size
          return null
        }
        const arr: number[] = []
        for (let i = 0; i < size / 4; i++) {
          arr.push(this.readUInt32())
        }
        return arr
      }

      case BASE_TYPES.UINT32Z & 0x1f: {
        if (size === 4) {
          const val = this.readUInt32()
          return val === 0 ? null : val
        }
        if (size % 4 !== 0) {
          this.offset += size
          return null
        }
        const arr: number[] = []
        for (let i = 0; i < size / 4; i++) {
          arr.push(this.readUInt32())
        }
        return arr
      }

      case BASE_TYPES.SINT32 & 0x1f: {
        if (size === 4) {
          const val = this.readInt32()
          return val === 0x7fffffff ? null : val
        }
        if (size % 4 !== 0) {
          this.offset += size
          return null
        }
        const arr: number[] = []
        for (let i = 0; i < size / 4; i++) {
          arr.push(this.readInt32())
        }
        return arr
      }

      case BASE_TYPES.FLOAT32 & 0x1f: {
        if (size === 4) {
          const val = this.readFloat32()
          return Number.isNaN(val) ? null : val
        }
        if (size % 4 !== 0) {
          this.offset += size
          return null
        }
        const arr: number[] = []
        for (let i = 0; i < size / 4; i++) {
          arr.push(this.readFloat32())
        }
        return arr
      }

      case BASE_TYPES.FLOAT64 & 0x1f: {
        if (size === 8) {
          const val = this.readFloat64()
          return Number.isNaN(val) ? null : val
        }
        if (size % 8 !== 0) {
          this.offset += size
          return null
        }
        const arr: number[] = []
        for (let i = 0; i < size / 8; i++) {
          arr.push(this.readFloat64())
        }
        return arr
      }

      case BASE_TYPES.STRING: {
        const strBytes = this.buffer.slice(this.offset, this.offset + size)
        this.offset += size
        const nullIndex = strBytes.indexOf(0)
        const str = strBytes.toString('utf8', 0, nullIndex >= 0 ? nullIndex : size)
        return str.length > 0 ? str : null
      }

      case BASE_TYPES.UINT64 & 0x1f:
      case BASE_TYPES.UINT64Z & 0x1f: {
        if (size === 8) {
          const val = this.readUInt64()
          return val
        }
        this.offset += size
        return null
      }

      case BASE_TYPES.SINT64 & 0x1f: {
        if (size === 8) {
          const val = this.readInt64()
          return val
        }
        this.offset += size
        return null
      }

      case BASE_TYPES.BYTE:
      default: {
        const bytes = this.buffer.slice(this.offset, this.offset + size)
        this.offset += size
        return bytes
      }
    }
  }

  private readUInt16(): number {
    const val = this.littleEndian
      ? this.buffer.readUInt16LE(this.offset)
      : this.buffer.readUInt16BE(this.offset)
    this.offset += 2
    return val
  }

  private readInt16(): number {
    const val = this.littleEndian
      ? this.buffer.readInt16LE(this.offset)
      : this.buffer.readInt16BE(this.offset)
    this.offset += 2
    return val
  }

  private readUInt32(): number {
    const val = this.littleEndian
      ? this.buffer.readUInt32LE(this.offset)
      : this.buffer.readUInt32BE(this.offset)
    this.offset += 4
    return val
  }

  private readInt32(): number {
    const val = this.littleEndian
      ? this.buffer.readInt32LE(this.offset)
      : this.buffer.readInt32BE(this.offset)
    this.offset += 4
    return val
  }

  private readFloat32(): number {
    const val = this.littleEndian
      ? this.buffer.readFloatLE(this.offset)
      : this.buffer.readFloatBE(this.offset)
    this.offset += 4
    return val
  }

  private readFloat64(): number {
    const val = this.littleEndian
      ? this.buffer.readDoubleLE(this.offset)
      : this.buffer.readDoubleBE(this.offset)
    this.offset += 8
    return val
  }

  private readUInt64(): bigint {
    const val = this.littleEndian
      ? this.buffer.readBigUInt64LE(this.offset)
      : this.buffer.readBigUInt64BE(this.offset)
    this.offset += 8
    return val
  }

  private readInt64(): bigint {
    const val = this.littleEndian
      ? this.buffer.readBigInt64LE(this.offset)
      : this.buffer.readBigInt64BE(this.offset)
    this.offset += 8
    return val
  }
}

export interface FitMessage {
  globalMsgNum: number
  fields: Record<number, unknown>
}

export interface FitParseResult {
  header: FitFileHeader
  messages: FitMessage[]
}

// Utility functions for converting FIT values
export function fitTimestampToDate(timestamp: number): Date {
  return new Date(FIT_EPOCH + timestamp * 1000)
}

export function semicirclesToDegrees(semicircles: number): number {
  return semicircles * (180 / Math.pow(2, 31))
}

export function degreesToSemicircles(degrees: number): number {
  return degrees * (Math.pow(2, 31) / 180)
}
