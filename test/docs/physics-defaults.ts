import { QueryFilter } from '../../src/physics/queries.ts';

/** Include the mask getter alongside the filter's own fields. */
export function queryDefaults() {
  const filter = new QueryFilter();
  return { ...filter, mask: filter.mask };
}
