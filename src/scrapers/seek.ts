import type { JobSearchParams, PlatformResult, Job, EmploymentType, SalaryType, DatePosted } from '../types.js';
import { createHttpClient } from '../utils/http.js';
import { makeJobId, truncate } from './base.js';

// au.seek.com URL filter params
const WORK_TYPE_MAP: Record<EmploymentType, string> = {
  fulltime: '242',
  parttime: '243',
  contract: '244',
  casual: '245',
};

const SALARY_TYPE_MAP: Record<SalaryType, string> = {
  yearly: 'annual',
  monthly: 'monthly',
  hourly: 'hourly',
};

const DATE_RANGE_MAP: Record<DatePosted, number> = {
  '24h': 1,
  '2d': 3,
  '3d': 3,
  '7d': 7,
  '30d': 30,
};

// Seek Apollo cache job shape (subset of fields we use)
interface SeekApolloJob {
  id?: string;
  title?: string;
  companyName?: string;
  salaryLabel?: string;
  teaser?: string;
  roleId?: string;
  listingDate?: { dateTimeUtc?: string; [k: string]: string | undefined };
  locations?: Array<{ label?: string }>;
}

function slugify(s: string): string {
  return s.trim().replace(/\s+/g, '-').replace(/[^a-zA-Z0-9-]/g, '');
}

function extractApolloData(html: string): Record<string, unknown> | null {
  const m = html.match(/window\.SEEK_APOLLO_DATA\s*=\s*(\{[\s\S]*?);\s*window\./);
  if (!m) return null;
  try {
    return JSON.parse(m[1]) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function resolveRef(cache: Record<string, unknown>, ref: string): SeekApolloJob | null {
  const entry = cache[ref];
  if (!entry || typeof entry !== 'object') return null;
  return entry as SeekApolloJob;
}

export async function seekSearch(params: JobSearchParams): Promise<PlatformResult> {
  // Seek migrated from www.seek.com.au to au.seek.com.
  // The old /api/chalice-search endpoint is gone (404). Instead we hit the
  // search results page and parse the Apollo SSR cache embedded in the HTML.
  const client = createHttpClient({
    Referer: 'https://au.seek.com/',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-User': '?1',
    'Upgrade-Insecure-Requests': '1',
  });

  const page = params.page ?? 1;
  const keywordSlug = slugify(params.keyword.toLowerCase());
  const locationSlug = slugify(params.location);

  const url = `https://au.seek.com/${keywordSlug}-jobs/in-${locationSlug}`;

  const query: Record<string, string | number> = { page };
  if (params.date_posted) query.daterange = DATE_RANGE_MAP[params.date_posted];
  if (params.employment_type?.length) {
    query.worktype = params.employment_type.map((t) => WORK_TYPE_MAP[t]).join(',');
  }
  if (params.salary_type) query.salarytype = SALARY_TYPE_MAP[params.salary_type];
  if (params.salary_min != null || params.salary_max != null) {
    const min = params.salary_min ?? 0;
    const max = params.salary_max ?? 999999;
    query.salaryrange = `${min}-${max}`;
  }

  try {
    const resp = await client.get(url, {
      params: query,
      headers: {
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-AU,en;q=0.9',
      },
    });

    const html = resp.data as string;
    const cache = extractApolloData(html);
    if (!cache) {
      return { platform: 'seek', jobs: [], page, error: 'Seek: could not extract Apollo cache from page' };
    }

    // Find the jobSearchV6(...) key in ROOT_QUERY
    const rootQuery = cache['ROOT_QUERY'] as Record<string, unknown> | undefined;
    if (!rootQuery) {
      return { platform: 'seek', jobs: [], page, error: 'Seek: ROOT_QUERY not found in Apollo cache' };
    }

    const jobSearchKey = Object.keys(rootQuery).find((k) => k.startsWith('jobSearchV6('));
    if (!jobSearchKey) {
      return { platform: 'seek', jobs: [], page, error: 'Seek: no jobSearchV6 result in Apollo cache' };
    }

    const result = rootQuery[jobSearchKey] as { data?: Array<{ __ref?: string }>; totalCount?: number };
    const refs = result?.data ?? [];

    const perPage = Math.min(params.per_page ?? 10, 25);
    const jobs: Job[] = [];

    for (const ref of refs) {
      if (!ref.__ref) continue;
      const jobData = resolveRef(cache, ref.__ref);
      if (!jobData) continue;

      const appCount = null; // Not exposed in Apollo cache (requires separate job detail call)

      if (params.max_applications != null && appCount != null && (appCount as number) > params.max_applications) {
        continue;
      }

      const id = String(jobData.id ?? '');
      const location = jobData.locations?.[0]?.label ?? '';
      const postedAt = jobData.listingDate?.dateTimeUtc ?? '';

      jobs.push({
        id: makeJobId('seek', id),
        title: String(jobData.title ?? ''),
        company: String(jobData.companyName ?? ''),
        location,
        employment_type: undefined,
        salary: String(jobData.salaryLabel ?? '') || undefined,
        description: jobData.teaser ? truncate(String(jobData.teaser)) : undefined,
        url: `https://au.seek.com/job/${id}`,
        posted_at: postedAt || undefined,
        applications_count: appCount,
        platform: 'seek',
      });

      if (jobs.length >= perPage) break;
    }

    // totalCount lives in the GraphQL result but the Apollo cache stores it
    // on the SearchV6Result under `totalCount` if present (it's in the page state JSON)
    const totalCountMatch = html.match(/"totalCount":(\d+)/);
    const total = totalCountMatch ? parseInt(totalCountMatch[1], 10) : undefined;

    return { platform: 'seek', jobs, total, page };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { platform: 'seek', jobs: [], page, error: `Seek: ${msg}` };
  }
}
