import type { Job, JobSearchParams, PlatformResult } from '../types.js';

export interface Scraper {
  search(params: JobSearchParams): Promise<PlatformResult>;
}

export function makeJobId(platform: string, raw: string): string {
  return `${platform}-${raw.replace(/\W+/g, '-').toLowerCase()}`;
}

export function truncate(text: string, max = 400): string {
  return text.length > max ? text.slice(0, max).trimEnd() + '...' : text;
}
