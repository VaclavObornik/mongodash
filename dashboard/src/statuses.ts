import type { ReactiveTaskRecord } from '@shared/types';

// `processing_dirty` runs now too, so it is a part of "processing" in the filter and in the counts
export const statusGroups: Record<string, ReactiveTaskRecord['status'][]> = {
    pending: ['pending'],
    processing: ['processing', 'processing_dirty'],
    completed: ['completed'],
    failed: ['failed'],
};
export const statusOptions = Object.keys(statusGroups);

export const toShownStatus = (status: string): string => statusOptions.find((option) => statusGroups[option].some((stored) => stored === status)) ?? status;

export const toShownStatuses = (statuses: string): string[] => [...new Set(statuses.split(',').filter(Boolean).map(toShownStatus))];

export const toStoredStatuses = (statuses: string): string =>
    statuses
        .split(',')
        .flatMap((status) => statusGroups[status] ?? [status])
        .join(',');
