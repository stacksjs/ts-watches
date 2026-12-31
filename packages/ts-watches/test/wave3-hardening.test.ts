import { describe, expect, test } from 'bun:test'
import { FitParser } from '../src/fit/parser'
import { courseToTcx, createCourse } from '../src/workouts/course'
import { HttpClient } from '../../ts-garmin/src/common/HttpClient'

describe('ts-watches Wave-3 hardening', () => {
  test('courseToTcx computes accurate cumulative distances without off-by-one shift', () => {
    const course = createCourse('Loop')
      .addPoint(37.7749, -122.4194)
      .addPoint(37.7759, -122.4194)
      .addPoint(37.7769, -122.4194)
      .build()
    const tcx = courseToTcx(course)
    const trackDists = [...tcx.matchAll(/<Trackpoint>[\s\S]*?<DistanceMeters>([\d.]+)<\/DistanceMeters>/g)].map(m => Number(m[1]))
    expect(trackDists).toHaveLength(3)
    expect(trackDists[0]).toBe(0)
    expect(trackDists[1]).toBeGreaterThan(100)
    expect(trackDists[2]).toBeGreaterThan(trackDists[1]! + 100)
  })

  test('CourseBuilder.reverse computes positive POI distances before build()', () => {
    const builder = createCourse('OutAndBack')
      .addPoint(37.7749, -122.4194)
      .addPoint(37.7849, -122.4194)
      .addCoursePoint(37.7769, -122.4194, 'Water', 'water')
    builder.reverse()
    const reversed = builder.build()
    expect(reversed.coursePoints[0]!.distance).toBeGreaterThan(0)
  })

  test('FitParser handles truncated buffer without OOB RangeError', () => {
    // 14-byte header claiming dataSize = 10000, but buffer has only 18 bytes
    const buf = Buffer.alloc(18)
    buf.writeUInt8(14, 0)
    buf.writeUInt8(0x20, 1)
    buf.writeUInt16LE(2100, 2)
    buf.writeUInt32LE(10000, 4)
    buf.write('.FIT', 8, 'ascii')
    const parser = new FitParser(buf)
    expect(() => parser.parse()).not.toThrow()
  })

  test('Garmin HttpClient preserves hyphenated cookie names and base64 = values', () => {
    const client = new HttpClient({} as any)
    const headers = new Headers()
    headers.append('set-cookie', 'GARMIN-SSO-CUST-GUID=abc=def==; Path=/; HttpOnly')
    headers.append('set-cookie', 'XSRF-TOKEN=tok123=; Path=/')
    const resp = new Response('', { headers })
    ;(client as unknown as { extractCookies: (r: Response) => void }).extractCookies(resp)
    const cookieHeader = (client as unknown as { getCookieHeader: () => string }).getCookieHeader()
    expect(cookieHeader).toContain('GARMIN-SSO-CUST-GUID=abc=def==')
    expect(cookieHeader).toContain('XSRF-TOKEN=tok123=')
  })
})
