export type Platform = 'seek' | 'linkedin';
export type EmploymentType = 'fulltime' | 'parttime' | 'contract' | 'casual';
export type SalaryType = 'hourly' | 'monthly' | 'yearly';
export type DatePosted = '24h' | '2d' | '3d' | '7d' | '30d';

export interface JobSearchParams {
  keyword: string;
  location: string;
  radius?: number; // default 50 (km)
  employment_type?: EmploymentType[];
  salary_type?: SalaryType;
  salary_min?: number;
  salary_max?: number;
  date_posted?: DatePosted;
  max_applications?: number;
  platforms?: Platform[];
  page?: number;
  per_page?: number; // default 10, max 25
}

export interface Job {
  id: string;
  title: string;
  company: string;
  location: string;
  employment_type?: string;
  salary?: string;
  description?: string;
  url: string;
  posted_at?: string;
  applications_count?: number | null;
  /** Platform badges shown on the listing, e.g. "Be an early applicant", "Actively Hiring". */
  badges?: string[];
  platform: Platform;
}

export interface PlatformResult {
  platform: Platform;
  jobs: Job[];
  /**
   * Platform-reported result count. On Seek this is a BLENDED pool
   * (lexical + semantic + rst) whose semantic half is A/B-sized per request,
   * so it swings wildly between pages of one identical query. Prefer
   * `keyword_matches` when deciding how much of a search is real.
   */
  total?: number;
  /**
   * How many results actually matched the keyword lexically, where the
   * platform exposes it. Seek reports this as `mordor:count_ir`; results
   * beyond it are semantic near-neighbours, not keyword matches.
   */
  keyword_matches?: number;
  page: number;
  error?: string;
  /** Non-fatal notes, e.g. a requested filter the platform silently ignores. */
  warnings?: string[];
}

export interface SearchResponse {
  results: PlatformResult[];
  params: JobSearchParams;
  fetched_at: string;
}
