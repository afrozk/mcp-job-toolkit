import type { JobSearchParams, PlatformResult, Job, EmploymentType, SalaryType, DatePosted } from '../types.js';
import { createHttpClient } from '../utils/http.js';
import { makeJobId, truncate } from './base.js';

// au.seek.com URL filter params
// Seek serves 32 results per search page (probed 2026-09-07). Used to convert
// the lexical-match count into "how many pages of this search are real".
const SEEK_RESULTS_PER_PAGE = 32;

// Seek applies this server-side regardless of what we ask for; params.radius is
// never sent, so anything other than this value is silently dropped.
const SEEK_DEFAULT_RADIUS_KM = 50;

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

// Seek Apollo cache job shape — jobSearchV7 (2026-09: Seek migrated V6 -> V7).
// V7 differences from V6:
//   * ROOT_QUERY key is `jobSearchV7(...)`, not `jobSearchV6(...)`
//   * results live at `.results.jobs[]`, not `.data[]`
//   * job objects are INLINE, not `__ref` pointers (only location/organisation are refs)
//   * companyName -> advertiser.name, listingDate.dateTimeUtc -> listedAt,
//     locations[0].label -> location.__ref -> displayName.text
//   * work type and salary now live under `cjs`
interface SeekV7Ref { __ref?: string }

interface SeekV7Job {
  id?: string;
  title?: string;
  abstract?: string;
  listedAt?: { dateTimeUtc?: string };
  advertiser?: { name?: string };
  organisation?: SeekV7Ref;
  location?: SeekV7Ref;
  cjs?: {
    workTypes?: Array<Record<string, unknown>>;
    salary?: {
      hideSalary?: boolean;
      minimum?: number;
      maximum?: number;
      currency?: string;
      displayValue?: string | null;
    };
  };
  [k: string]: unknown;
}

// Apollo stores fields-with-arguments as `name({"locale":"en-AU"})`. Look up by prefix.
function fieldByPrefix(obj: Record<string, unknown> | undefined, prefix: string): unknown {
  if (!obj) return undefined;
  if (prefix in obj) return obj[prefix];
  const k = Object.keys(obj).find((key) => key.startsWith(prefix + '('));
  return k ? obj[k] : undefined;
}

// Only surface the salary Seek actually displays.
//
// The Apollo cache also carries `minimum`/`maximum` when `hideSalary` is true,
// but those values are NOT trustworthy: probed 2026-09-06, two "AnnualPackage"
// listings returned 8000000 and 7000 respectively — three orders of magnitude
// apart for comparable roles. Whatever that field means when hidden, it is not
// a salary in a consistent unit, so reconstructing a range from it would emit
// confidently wrong numbers. Use displayValue only.
function formatSalary(sal: NonNullable<SeekV7Job['cjs']>['salary']): string | undefined {
  return sal?.displayValue || undefined;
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

function resolveRef(cache: Record<string, unknown>, ref: string): Record<string, unknown> | null {
  const entry = cache[ref];
  if (!entry || typeof entry !== 'object') return null;
  return entry as Record<string, unknown>;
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

    const jobSearchKey = Object.keys(rootQuery).find((k) => k.startsWith('jobSearchV7('));
    if (!jobSearchKey) {
      return { platform: 'seek', jobs: [], page, error: 'Seek: no jobSearchV7 result in Apollo cache (Seek may have bumped the GraphQL version again)' };
    }

    const result = rootQuery[jobSearchKey] as {
      results?: { jobs?: SeekV7Job[]; pagination?: { resultCount?: number } };
      metadata?: { sol?: { tags?: Record<string, string> } };
    };
    const rawJobs = result?.results?.jobs ?? [];

    // Seek blends three retrieval channels into one ranked list and reports
    // their union as pagination.resultCount:
    //   mordor:count_ir  - lexical/keyword matches
    //   mordor:count_vec - semantic near-neighbours
    //   mordor:count_rst - remainder
    // Probed 2026-09-07 for "integration developer" in Sydney: 75 + 142 + 25 = 242,
    // exactly resultCount. Quoting the phrase drops count_vec to 0, which is what
    // identifies vec as semantic recall rather than keyword matching.
    //
    // Two consequences the caller has to know about:
    //  1. Only the first ~count_ir results are keyword matches. Past that, Seek is
    //     serving the semantic neighbourhood - a search for "integration developer"
    //     yields "Senior Industrial Designer" and "Head of IT" by page 4. That is
    //     Seek working as designed, not a scrape failure.
    //  2. count_vec is A/B-sized per request (see mordor__flights), so resultCount
    //     for one identical query swung 242 -> 903 between two consecutive pages.
    //     resultCount is therefore not a usable measure of pool size.
    const solTags = result?.metadata?.sol?.tags ?? {};
    const lexicalCount = Number(solTags['mordor:count_ir']);
    const warnings: string[] = [];

    const perPage = Math.min(params.per_page ?? 10, 25);
    const jobs: Job[] = [];
    // Promoted/featured ads can appear both in their own slot and in the main
    // list, so the same id shows up twice. Dedupe before applying per_page.
    const seenIds = new Set<string>();

    for (const jobData of rawJobs) {
      if (!jobData || typeof jobData !== 'object') continue;

      // Not exposed in the search Apollo cache; would need a per-job detail call.
      const appCount = null;
      if (params.max_applications != null && appCount != null) continue;

      const id = String(jobData.id ?? '');
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);

      const locNode = jobData.location?.__ref ? resolveRef(cache, jobData.location.__ref) : null;
      const displayName = locNode?.['displayName'] as { text?: string } | undefined;
      const location = displayName?.text ?? '';

      const orgNode = jobData.organisation?.__ref ? resolveRef(cache, jobData.organisation.__ref) : null;
      const company = String(jobData.advertiser?.name ?? orgNode?.['name'] ?? '');

      const workTypes = (jobData.cjs?.workTypes ?? [])
        .map((wt) => fieldByPrefix(wt as Record<string, unknown>, 'name'))
        .filter((v): v is string => typeof v === 'string');

      jobs.push({
        id: makeJobId('seek', id),
        title: String(jobData.title ?? ''),
        company,
        location,
        employment_type: workTypes.length ? workTypes.join(', ') : undefined,
        salary: formatSalary(jobData.cjs?.salary),
        description: jobData.abstract ? truncate(String(jobData.abstract)) : undefined,
        url: `https://au.seek.com/job/${id}`,
        posted_at: jobData.listedAt?.dateTimeUtc || undefined,
        applications_count: appCount,
        platform: 'seek',
      });

      if (jobs.length >= perPage) break;
    }

    // V7 exposes the count on results.pagination. The old regex over the raw
    // HTML for "totalCount" picked up whichever facet appeared first and gave
    // inconsistent numbers across identical searches (268 vs 176 vs 167).
    const total = result?.results?.pagination?.resultCount;
    const keywordMatches = Number.isFinite(lexicalCount) ? lexicalCount : undefined;

    if (keywordMatches != null) {
      const lastUsefulPage = Math.max(1, Math.ceil(keywordMatches / SEEK_RESULTS_PER_PAGE));
      if (page > lastUsefulPage) {
        warnings.push(
          `Seek: page ${page} is past the keyword-match pool (${keywordMatches} lexical matches, ` +
            `~${lastUsefulPage} page${lastUsefulPage === 1 ? '' : 's'}). Results here are semantic ` +
            `near-misses, not keyword matches - widen the keyword instead of paging deeper.`,
        );
      }
      if (total != null && total > keywordMatches * 2) {
        warnings.push(
          `Seek: total (${total}) is a blended lexical+semantic pool and is A/B-sized per request; ` +
            `only ${keywordMatches} results actually match the keyword. Do not treat total as pool size.`,
        );
      }
    }

    if (params.radius != null && params.radius !== SEEK_DEFAULT_RADIUS_KM) {
      warnings.push(
        `Seek: radius is not sent - Seek always applies its own distanceKms:${SEEK_DEFAULT_RADIUS_KM}. ` +
          `The requested radius of ${params.radius}km was ignored.`,
      );
    }

    return {
      platform: 'seek',
      jobs,
      total,
      keyword_matches: keywordMatches,
      page,
      warnings: warnings.length ? warnings : undefined,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { platform: 'seek', jobs: [], page, error: `Seek: ${msg}` };
  }
}
