/** @jest-environment node */
import { NextRequest } from 'next/server';
import {
  boundedNumber,
  boundedString,
  readJsonObject,
  RequestValidationError,
} from '../lib/validation/request';

const requestWith = (body: string, headers: Record<string, string> = {}) =>
  new NextRequest('https://app.example/api/x', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
  });

test('readJsonObject parses plain objects', async () => {
  await expect(readJsonObject(requestWith('{"a":1}'))).resolves.toEqual({ a: 1 });
});

test('readJsonObject rejects arrays, scalars and malformed JSON with 400', async () => {
  await expect(readJsonObject(requestWith('[1,2]'))).rejects.toMatchObject({ status: 400 });
  await expect(readJsonObject(requestWith('"x"'))).rejects.toMatchObject({ status: 400 });
  await expect(readJsonObject(requestWith('{bad'))).rejects.toMatchObject({ status: 400 });
  await expect(readJsonObject(requestWith(''))).rejects.toBeInstanceOf(RequestValidationError);
});

test('readJsonObject rejects oversized declared bodies with 413 before parsing', async () => {
  await expect(
    readJsonObject(requestWith('{}', { 'content-length': '999999' }), { maxBytes: 1024 }),
  ).rejects.toMatchObject({ status: 413 });
});

test('boundedString enforces type, presence and length', () => {
  expect(boundedString('  hi  ', 'name', { required: true, max: 10 })).toBe('hi');
  expect(() => boundedString('', 'name', { required: true })).toThrow('required');
  expect(() => boundedString('x'.repeat(11), 'name', { max: 10 })).toThrow('exceeds');
  expect(() => boundedString(42, 'name')).toThrow('must be a string');
  expect(boundedString(undefined, 'name')).toBe('');
});

test('boundedNumber enforces range and requiredness', () => {
  expect(boundedNumber('42', 'qty', { min: 0, max: 100 })).toBe(42);
  expect(() => boundedNumber(-1, 'qty', { min: 0 })).toThrow('at least');
  expect(() => boundedNumber(101, 'qty', { max: 100 })).toThrow('exceeds');
  expect(() => boundedNumber('abc', 'qty', { required: true })).toThrow('must be a number');
  expect(boundedNumber(undefined, 'qty')).toBe(0);
});
