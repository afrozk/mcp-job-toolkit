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

function parseApplicationCount(text: string): number | null {
  const m = text.match(/(\d+)/);
  return m ? parseInt(m[1], 10) : null;
}

export async function linkedinSearch(params: JobSearchParams): Promise<PlatformResult> {
  const client = createHttpClient({
    Referer: 'https://www.linkedin.com/',
    'X-Li-Lang': 'en_AU',
  });

  const page = params.page ?? 1;
  const perPage = Math.min(params.per_page ?? 10, 25);
  const start = (page - 1) * perPage;
  const radiusMiles = kmToMiles(params.radius ?? 50);

  const query: Record<string, string | number> = {
    keywords: params.keyword,
    location: `${params.location}, Australia`,
    distance: radiusMiles,
    start,
    count: perPage,
  };

  if (params.employment_type?.length) {
    query.f_JT = params.employment_type.map((t) => JOB_TYPE_MAP[t]).join(',');
  }
  if (params.date_posted) {
    query.f_TPR = TIME_FILTER_MAP[params.date_posted];
  }

  try {
    const resp = await client.get(
      'https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search',
      { params: query, headers: { Accept: 'text/html,*/*' } }
    );

    const $ = cheerio.load(resp.data as string);
    const jobs: Job[] = [];

    $('li').each((_, el) => {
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
      const applicantText = card
        .find('.num-applicants__caption, .applicant-count')
        .text()
        .trim();
      const appCount = applicantText ? parseApplicationCount(applicantText) : null;

      if (!title || !url) return;
      if (params.max_applications != null && appCount != null && appCount > params.max_applications) {
        return;
      }

      const rawId = url.split('/').filter(Boolean).pop() ?? url;
      jobs.push({
        id: makeJobId('linkedin', rawId),
        title,
        company,
        location,
        employment_type: undefined,
        salary: undefined,
        description: undefined,
        url,
        posted_at: postedAt || undefined,
        applications_count: appCount,
        platform: 'linkedin',
      });
    });

    return { platform: 'linkedin', jobs, page };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { platform: 'linkedin', jobs: [], page, error: msg };
  }
}
