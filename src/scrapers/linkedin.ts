import * as cheerio from 'cheerio';
import type { JobSearchParams, PlatformResult, Job, EmploymentType, DatePosted } from '../types.js';
import { createHttpClient, kmToMiles } from '../utils/http.js';
import { makeJobId, truncate } from './base.js';

const JOB_TYPE_MAP: Record<EmploymentType, string> = {
  fulltime: 'F',
  parttime: 'P',
  contract: 'C',
  casual: 'T',
};

const TIME_FILTER_MAP: Record<DatePosted, string> = {
  '24h': 'r86400',
  '2d': 'r172800',
  '3d': 'r259200',
  '7d': 'r604800',
  '30d': 'r2592000',
};

// LinkedIn's guest search endpoint returns a fixed page of 10 regardless of the
// `count` parameter (verified 2026-09-06 with count=5/10/25 — all returned 10).
// Honour per_page by walking `start` instead, which does paginate correctly.
const GUEST_PAGE_SIZE = 10;

export async function linkedinSearch(params: JobSearchParams): Promise<PlatformResult> {
  const client = createHttpClient({
    Referer: 'https://www.linkedin.com/',
    'X-Li-Lang': 'en_AU',
  });

  const page = params.page ?? 1;
  const perPage = Math.min(params.per_page ?? 10, 25);
  const radiusMiles = kmToMiles(params.radius ?? 50);
  const warnings: string[] = [];

  // f_JT is accepted by the guest endpoint but has no effect: verified
  // 2026-09-06, f_JT=F (full time) and f_JT=C (contract) returned byte-identical
  // result sets for the same query. Sending it would give false confidence that
  // an employment-type filter had been applied, so we don't send it and we say so.
  if (params.employment_type?.length) {
    warnings.push(
      'LinkedIn: employment_type is not supported — the guest search endpoint ignores the filter. ' +
        'Results are unfiltered by work type; verify from each job posting.'
    );
  }
  if (params.max_applications != null) {
    warnings.push(
      'LinkedIn: max_applications is not supported — the guest search cards carry no applicant count. ' +
        'Use the "Be an early applicant" badge as a low-competition proxy instead.'
    );
  }

  try {
    const jobs: Job[] = [];
    const seenIds = new Set<string>();
    const firstStart = (page - 1) * GUEST_PAGE_SIZE;

    // Walk guest pages until we have perPage jobs or the endpoint runs dry.
    for (let offset = 0; jobs.length < perPage; offset += GUEST_PAGE_SIZE) {
      const resp = await client.get(
        'https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search',
        {
          params: {
            keywords: params.keyword,
            location: `${params.location}, Australia`,
            distance: radiusMiles,
            start: firstStart + offset,
            ...(params.date_posted ? { f_TPR: TIME_FILTER_MAP[params.date_posted] } : {}),
          },
          headers: { Accept: 'text/html,*/*' },
        }
      );

      const $ = cheerio.load(resp.data as string);
      const cards = $('li');
      if (cards.length === 0) break;
      const before = jobs.length;

      cards.each((_, el) => {
        if (jobs.length >= perPage) return;
      const card = $(el);
      const linkEl = card.find('a.base-card__full-link');
      const url = linkEl.attr('href')?.split('?')[0] ?? '';
      const title =
        card.find('.base-search-card__title').text().trim() ||
        linkEl.attr('aria-label')?.trim() ||
        '';
      const company = card.find('.base-search-card__subtitle').text().trim();
      const location = card.find('.job-search-card__location').text().trim();
      const postedAt =
        card.find('time').attr('datetime') ||
        card.find('.job-search-card__listdate').text().trim();
      // No applicant count exists on guest search cards — the old selectors
      // (.num-applicants__caption / .applicant-count) belong to the job detail
      // page. LinkedIn does surface badges, and "Be an early applicant" is a
      // usable low-competition proxy, so expose those instead of a null number.
      const badges = card
        .find('.job-posting-benefits__text')
        .map((_i, b) => $(b).text().trim())
        .get()
        .filter(Boolean);

      if (!title || !url) return;

      const rawId = url.split('/').filter(Boolean).pop() ?? url;
      const id = makeJobId('linkedin', rawId);
      if (seenIds.has(id)) return;
      seenIds.add(id);

      jobs.push({
        id,
        title,
        company,
        location,
        employment_type: undefined,
        salary: undefined,
        description: undefined,
        url,
        posted_at: postedAt || undefined,
        applications_count: null,
        badges: badges.length ? badges : undefined,
        platform: 'linkedin',
      });
      });

      // No new unique jobs on this page means we've reached the end.
      if (jobs.length === before) break;
    }

    return { platform: 'linkedin', jobs, page, warnings: warnings.length ? warnings : undefined };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { platform: 'linkedin', jobs: [], page, error: msg, warnings: warnings.length ? warnings : undefined };
  }
}
