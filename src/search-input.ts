import { z } from 'zod';
import { HttpError } from './http.js';
import type { XSearchInput } from './types.js';

const queryLimit = 16_000;
const handleLimit = 10;
export const authModeSchema = z.enum(['auto', 'api_key', 'oauth']);

export const searchInputSchema = z.strictObject({
  query: z.string().describe('Search query, maximum 16000 characters after trimming'),
  allowed_x_handles: z.array(z.string()).max(handleLimit).optional()
    .describe('Only search these X handles, max 10. Mutually exclusive with excluded_x_handles.'),
  excluded_x_handles: z.array(z.string()).max(handleLimit).optional()
    .describe('Exclude these X handles, max 10. Mutually exclusive with allowed_x_handles.'),
  from_date: z.string().optional().describe('Inclusive start date in YYYY-MM-DD, at most today UTC'),
  to_date: z.string().optional().describe('Exclusive end date in YYYY-MM-DD, later than from_date'),
  enable_image_understanding: z.boolean().optional().describe('Analyze images in matching posts'),
  enable_video_understanding: z.boolean().optional().describe('Analyze videos in matching posts'),
  detail: z.enum(['concise', 'detailed']).optional().describe('Concise by default. Use detailed for a longer answer and more evidence.'),
});

function invalidInput(message: string): HttpError {
  return new HttpError('INVALID_ARGUMENT', `Validation error: ${message}`);
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/** Validate a real calendar date before comparing ISO date strings. */
export function validateCalendarDate(dateStr: string, fieldName: string): { year: number; month: number; day: number } {
  if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    throw invalidInput(`${fieldName} must be formatted as YYYY-MM-DD`);
  }
  const [year, month, day] = dateStr.split('-').map(Number);
  if (month < 1 || month > 12) {
    throw invalidInput(`${fieldName} has invalid month: ${month}`);
  }
  const daysInMonth = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (day < 1 || day > daysInMonth[month - 1]) {
    throw invalidInput(`${fieldName} has invalid day ${day} for month ${month} of year ${year}`);
  }
  return { year, month, day };
}

/** Strip leading @ and validate the X handle length and character set. */
export function validateAndNormalizeHandles(handles: unknown[], fieldName: string): string[] {
  if (!Array.isArray(handles)) {
    throw invalidInput(`${fieldName} must be an array of strings`);
  }
  if (handles.length > handleLimit) {
    throw invalidInput(`${fieldName} cannot exceed ${handleLimit} handles`);
  }
  return handles.map((handle, index) => {
    if (typeof handle !== 'string') {
      throw invalidInput(`${fieldName}[${index}] must be a string`);
    }
    const clean = handle.replace(/^@+/, '').trim();
    if (!/^[A-Za-z0-9_]{1,15}$/.test(clean)) {
      throw invalidInput(`${fieldName}[${index}] must be 1-15 characters matching [A-Za-z0-9_]`);
    }
    return clean;
  });
}

/** Apply the same search rules before credentials are looked up or xAI is called. */
export function validateSearchParams(rawParams: unknown): XSearchInput {
  const parsed = searchInputSchema.safeParse(rawParams);
  if (!parsed.success) {
    const detail = parsed.error.issues.map(issue =>
      issue.path.length ? `${issue.path.join('.')}: ${issue.message}` : issue.message).join('; ');
    throw invalidInput(detail);
  }
  const params: XSearchInput = parsed.data;
  const query = params.query.trim();
  if (!query) throw invalidInput('"query" cannot be empty');
  if (query.length > queryLimit) {
    throw invalidInput(`"query" exceeds maximum length of ${queryLimit} characters (got ${query.length})`);
  }

  const allowed = params.allowed_x_handles && validateAndNormalizeHandles(params.allowed_x_handles, 'allowed_x_handles');
  const excluded = params.excluded_x_handles && validateAndNormalizeHandles(params.excluded_x_handles, 'excluded_x_handles');
  if (allowed?.length && excluded?.length) {
    throw invalidInput('allowed_x_handles and excluded_x_handles cannot both be non-empty');
  }
  const { from_date: from, to_date: to } = params;
  if (from !== undefined) validateCalendarDate(from, 'from_date');
  if (to !== undefined) validateCalendarDate(to, 'to_date');
  if (from && to && from >= to) {
    throw invalidInput(`from_date (${from}) must be strictly earlier than to_date (${to})`);
  }
  if (from) {
    const todayUtc = new Date().toISOString().slice(0, 10);
    if (from > todayUtc) {
      throw invalidInput(`from_date (${from}) cannot be later than today UTC (${todayUtc})`);
    }
  }

  return {
    query,
    allowed_x_handles: allowed,
    excluded_x_handles: excluded,
    from_date: from,
    to_date: to,
    enable_image_understanding: params.enable_image_understanding,
    enable_video_understanding: params.enable_video_understanding,
    detail: params.detail ?? 'concise',
  };
}
