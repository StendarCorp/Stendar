import type { DescribeResult } from '@stendar/client-protocol';
import type { OperationReference } from '@stendar/control/contracts/domain-envelopes';

export type Effect = 'read' | 'change';

export type Blocked = Pick<
  Extract<DescribeResult, { readonly kind: 'operation-described' }>,
  'restoringUnit' | 'blocker'
>;

export interface DescribedOperation {
  readonly reference: OperationReference;
  readonly effect: Effect;
  readonly recovery: 'by-key' | 'none' | 'unreadable';
  readonly blocked?: Blocked;
}

type Catalog = Map<string, DescribedOperation>;

export class OperationDescriptions {
  #revision: string | undefined;
  #catalog: Catalog = new Map();

  public of(catalogRevision: string): Catalog {
    if (this.#revision !== catalogRevision) {
      this.#revision = catalogRevision;
      this.#catalog = new Map();
    }
    return this.#catalog;
  }
}
