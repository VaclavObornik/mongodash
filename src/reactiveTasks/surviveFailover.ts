import { Collection } from 'mongodb';

/**
 * Options of a write that the change stream moves on from. The stream delivers only changes that a majority has,
 * so a failover must not undo the answer to them. With `w: 1` it can, and nobody would read the change again.
 */
export function surviveFailover({ writeConcern }: Pick<Collection, 'writeConcern'>): { writeConcern?: { w: 'majority' } } {
    // The app can have a limit with it. Another text is a custom write concern, which can be less than a majority.
    return writeConcern?.w === 'majority' ? {} : { writeConcern: { w: 'majority' } };
}
