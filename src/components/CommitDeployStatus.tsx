import { Tooltip, CustomTooltipTrigger } from '@capra/core';
import { WarningSolid } from '@capra/icons';
import { criblCommitDeployPath } from '../lib/criblLinks';
import type { GroupProductFilter } from '../lib/types';
import { GROUP_NOUN } from '../lib/productTerms';
import './CommitDeployStatus.css';

interface CommitDeployStatusProps {
  /** Real, uncommitted configuration changes across whatever Worker Group(s) are in scope. */
  pendingCommits: number;
  /** How many in-scope groups have a committed configuration that isn't deployed yet. */
  pendingDeployGroups: number;
  /** The one real Worker Group to send the redirect to — `undefined` under "All Worker Groups" (no
   *  single group to name in the URL), which makes the warning a plain indicator rather than a
   *  link, instead of guessing a group. */
  redirectGroupId: string | undefined;
  /** Which real Cribl URL shape `redirectGroupId` needs — Stream and Edge groups live under
   *  completely different Leader UI path prefixes (see `criblCommitDeployPath`'s own doc comment).
   *  Always the top-left toggle's own current product, since `redirectGroupId` is only ever a
   *  group from that same product-filtered scope. */
  redirectProduct: GroupProductFilter;
}

/** Why pending work matters here, not just in Cribl. Carried in the same tooltip as the count so
 *  there is one thing to hover rather than a warning and an adjacent "i" that explain each other. */
const ACCURACY_NOTE =
  'Flow accuracy and source attribution depend on this being clear. Once the changes are deployed, wait for data to start flowing and refresh if they are not visible, then use a shorter time window to see only the latest flow.';

/**
 * A single warning triangle, shown only when there is something pending.
 *
 * It was a full "Pending Commit & Deploy (n)" tag that was always present, including at zero — the
 * clean state occupied as much of the top bar as the state worth acting on, and an adjacent "i"
 * button carried a second tooltip explaining why the first one mattered. Now: nothing at all when
 * the count is zero, and one triangle when it is not, whose tooltip states the count and then the
 * accuracy note beneath it.
 *
 * The triangle keeps the redirect: it is the thing you would click on seeing it, and burying that
 * in a second control was what made the old tag wide. Without a single group to name (under "All
 * Worker Groups") it degrades to a plain indicator rather than linking somewhere arbitrary.
 */
export function CommitDeployStatus({ pendingCommits, pendingDeployGroups, redirectGroupId, redirectProduct }: CommitDeployStatusProps) {
  const total = pendingCommits + pendingDeployGroups;
  // Nothing pending is not a state worth any pixels: green-at-zero was reassurance nobody asked for,
  // in the row with the least room for it.
  if (total === 0) return null;

  const parts = [
    pendingCommits > 0 ? `${pendingCommits} uncommitted configuration change${pendingCommits === 1 ? '' : 's'}` : undefined,
    pendingDeployGroups > 0
      ? `${pendingDeployGroups} ${GROUP_NOUN[redirectProduct]}${pendingDeployGroups === 1 ? '' : 's'} with committed changes not yet deployed`
      : undefined,
  ].filter(Boolean);
  const countLine = `${parts.join('; ')} — not yet on the Workers.`;
  const title = `${countLine}\n\n${ACCURACY_NOTE}${redirectGroupId ? '\n\nSelect to review in Cribl.' : ''}`;

  return (
    <Tooltip title={title} placement="bottom">
      <CustomTooltipTrigger>
        <button
          type="button"
          className="commit-deploy-warning"
          aria-label={`${countLine} ${ACCURACY_NOTE}`}
          onClick={redirectGroupId ? () => window.open(criblCommitDeployPath(redirectGroupId, redirectProduct), '_blank', 'noopener,noreferrer') : undefined}
        >
          <WarningSolid aria-hidden="true" />
        </button>
      </CustomTooltipTrigger>
    </Tooltip>
  );
}
