import { useCallback, useEffect, useRef, useState } from 'react';
import { getWorkstreamTransport } from '../lib/workstream-transport';
import type { WorkstreamDelivery, WorkstreamDeliveryReview, WorkstreamMergedPullRequest } from '../types';

export interface DeliveryReviewState { review: WorkstreamDeliveryReview | null; deliveries: WorkstreamDelivery[]; mergedPullRequest?: WorkstreamMergedPullRequest; loading: boolean; error: string | null }

/** The integration result waiting to go into the target branch, kept fresh over the Workstream's changes. */
export function useDeliveryReview(workstreamId: string) {
  const [state, setState] = useState<DeliveryReviewState>({ review: null, deliveries: [], loading: true, error: null });
  const request = useRef(0);
  const refresh = useCallback(async () => {
    const seq = ++request.current;
    const res = await getWorkstreamTransport().deliveryReview({ workstreamId });
    if (seq !== request.current) return;
    setState((current) => (res.ok ? { review: res.review, deliveries: res.deliveries, mergedPullRequest: res.mergedPullRequest, loading: false, error: null } : { ...current, loading: false, error: res.error }));
  }, [workstreamId]);
  useEffect(() => {
    void refresh();
    const off = getWorkstreamTransport().onEvent((event) => { if (event.workstreamId === workstreamId) void refresh(); });
    return () => {
      request.current += 1;
      off();
    };
  }, [workstreamId, refresh]);
  return { ...state, refresh };
}
