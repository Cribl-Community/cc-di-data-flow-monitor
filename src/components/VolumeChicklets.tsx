import { Text } from '@capra/core';
import { formatMetric } from '../lib/format';
import { ReductionValue } from './ReductionValue';
import type { VolumeUnit } from '../lib/types';
import './VolumeChicklets.css';

interface VolumeChickletsProps {
  /** The left-most tile. Flow Explorer counts contributing flows; Signal Path counts the Sources on
   *  screen. Hidden entirely when `scopeLabel` is set — one focused component is not a count. */
  countLabel: string;
  count: number;
  inValue: number;
  outValue: number;
  unit: VolumeUnit;
  /** Set only when the figures describe one focused component rather than everything on screen. The
   *  tiles look identical either way, so without this a reader could not tell which question the
   *  numbers are answering. */
  scopeLabel?: string;
}

/**
 * The IN / OUT / Reduction summary, shared by Flow Explorer and both Signal Path canvases.
 *
 * One component and one aggregation helper (`lib/volumeTotals.ts`) behind every copy: the numbers
 * cannot differ between pages by accident, which is exactly what they used to do.
 */
export function VolumeChicklets({ countLabel, count, inValue, outValue, unit, scopeLabel }: VolumeChickletsProps) {
  return (
    <div className="volume-chicklets">
      {/* Fixed width, unlike its neighbours: this is the one tile whose content is a name rather
          than a number, and letting it size to that name made the whole group jump sideways as the
          pointer moved from one component to the next. */}
      <div className="volume-chicklet volume-chicklet--count">
        <Text as="span" variant="body-xs-semibold" color="subtle" FORCE__className="volume-chicklet-label">
          {scopeLabel ? 'Showing' : countLabel}
        </Text>
        {scopeLabel ? (
          <Text as="span" variant="body-sm-semibold" FORCE__className="volume-chicklet-scope" title={scopeLabel}>
            {scopeLabel}
          </Text>
        ) : (
          <Text as="span" variant="metric-sm" FORCE__className="volume-chicklet-mono">
            {count}
          </Text>
        )}
      </div>
      <div className="volume-chicklet">
        <Text as="span" variant="body-xs-semibold" color="subtle" FORCE__className="volume-chicklet-label">
          {scopeLabel ? 'In' : 'Total in'}
        </Text>
        <Text as="span" variant="metric-sm" FORCE__className="volume-chicklet-mono">
          {formatMetric(inValue, unit)}
        </Text>
      </div>
      <div className="volume-chicklet">
        <Text as="span" variant="body-xs-semibold" color="subtle" FORCE__className="volume-chicklet-label">
          {scopeLabel ? 'Out' : 'Total out'}
        </Text>
        <Text as="span" variant="metric-sm" FORCE__className="volume-chicklet-mono">
          {formatMetric(outValue, unit)}
        </Text>
      </div>
      <div className="volume-chicklet">
        <Text as="span" variant="body-xs-semibold" color="subtle" FORCE__className="volume-chicklet-label">
          Reduction
        </Text>
        <ReductionValue inValue={inValue} outValue={outValue} size="lg" />
      </div>
    </div>
  );
}
