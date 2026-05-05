import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

import type { JobSearchParams, Platform } from './types.js';
import { seekSearch } from './scrapers/seek.js';
import { linkedinSearch } from './scrapers/linkedin.js';

const ALL_PLATFORMS: Platform[] = ['seek', 'linkedin'];

const scraperMap: Record<Platform, (p: JobSearchParams) => ReturnType<typeof seekSearch>> = {
  seek: seekSearch,
  linkedin: linkedinSearch,
};

const server = new Server(
  { name: 'mcp-job-toolkit', version: '1.0.0' },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'search_jobs',
      description:
        'Search for jobs across Australian job platforms: Seek and LinkedIn. Supports keyword search, location with radius, employment type, salary, date posted, and application count filters.',
      inputSchema: {
        type: 'object',
        required: ['keyword', 'location'],
        properties: {
          keyword: {
            type: 'string',
            description: 'Job title, skill, or keyword to search for (e.g. "software engineer", "data analyst")',
          },
          location: {
            type: 'string',
            description: 'Australian city or suburb (e.g. "Melbourne", "Sydney CBD", "Brisbane QLD", "Perth")',
          },
          radius: {
            type: 'number',
            description: 'Search radius in km from the location (default: 50)',
            default: 50,
            minimum: 5,
            maximum: 200,
          },
          employment_type: {
            type: 'array',
            description: 'Filter by employment type. Multiple values allowed.',
            items: { type: 'string', enum: ['fulltime', 'parttime', 'contract', 'casual'] },
          },
          salary_type: {
            type: 'string',
            description: 'Salary payment frequency for filtering',
            enum: ['hourly', 'monthly', 'yearly'],
          },
          salary_min: {
            type: 'number',
            description: 'Minimum salary (in the currency unit matching salary_type, e.g. 80000 for yearly AUD)',
          },
          salary_max: {
            type: 'number',
            description: 'Maximum salary',
          },
          date_posted: {
            type: 'string',
            description: 'Only show jobs posted within this time window',
            enum: ['24h', '2d', '3d', '7d', '30d'],
          },
          max_applications: {
            type: 'number',
            description: 'Only show jobs with fewer than this many applicants (e.g. 10, 20, 25). Not all platforms expose application count.',
          },
          platforms: {
            type: 'array',
            description: 'Which platforms to search (default: all)',
            items: { type: 'string', enum: ['seek', 'linkedin'] },
          },
          page: {
            type: 'number',
            description: 'Page number for pagination (default: 1)',
            default: 1,
            minimum: 1,
          },
          per_page: {
            type: 'number',
            description: 'Results per page per platform (default: 10, max: 25)',
            default: 10,
            minimum: 1,
            maximum: 25,
          },
        },
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  if (request.params.name !== 'search_jobs') {
    return { content: [{ type: 'text', text: `Unknown tool: ${request.params.name}` }], isError: true };
  }

  const args = request.params.arguments as Record<string, unknown>;

  const params: JobSearchParams = {
    keyword: String(args.keyword ?? ''),
    location: String(args.location ?? ''),
    radius: typeof args.radius === 'number' ? args.radius : 50,
    employment_type: Array.isArray(args.employment_type) ? args.employment_type as JobSearchParams['employment_type'] : undefined,
    salary_type: typeof args.salary_type === 'string' ? args.salary_type as JobSearchParams['salary_type'] : undefined,
    salary_min: typeof args.salary_min === 'number' ? args.salary_min : undefined,
    salary_max: typeof args.salary_max === 'number' ? args.salary_max : undefined,
    date_posted: typeof args.date_posted === 'string' ? args.date_posted as JobSearchParams['date_posted'] : undefined,
    max_applications: typeof args.max_applications === 'number' ? args.max_applications : undefined,
    platforms: Array.isArray(args.platforms) ? args.platforms as Platform[] : ALL_PLATFORMS,
    page: typeof args.page === 'number' ? args.page : 1,
    per_page: typeof args.per_page === 'number' ? Math.min(args.per_page, 25) : 10,
  };

  if (!params.keyword) {
    return { content: [{ type: 'text', text: 'keyword is required' }], isError: true };
  }
  if (!params.location) {
    return { content: [{ type: 'text', text: 'location is required' }], isError: true };
  }

  const targetPlatforms = params.platforms ?? ALL_PLATFORMS;

  const settled = await Promise.allSettled(
    targetPlatforms.map((p) => scraperMap[p](params))
  );

  const results = settled.map((s, i) => {
    if (s.status === 'fulfilled') return s.value;
    return {
      platform: targetPlatforms[i],
      jobs: [],
      page: params.page ?? 1,
      error: s.reason instanceof Error ? s.reason.message : String(s.reason),
    };
  });

  const response = {
    results,
    params,
    fetched_at: new Date().toISOString(),
    summary: results.map((r) => ({
      platform: r.platform,
      count: r.jobs.length,
      total: r.total,
      error: r.error,
    })),
  };

  return {
    content: [{ type: 'text', text: JSON.stringify(response, null, 2) }],
  };
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write('MCP Job Toolkit server running\n');
}

main().catch((err) => {
  process.stderr.write(`Fatal: ${err}\n`);
  process.exit(1);
});
