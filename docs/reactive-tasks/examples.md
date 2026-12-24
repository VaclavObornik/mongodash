# Examples & Use Cases

A new task also runs for all documents that **already exist** and match its `filter`. If you do not want that, add a condition with a fixed date, for example `createdAt: { $gte: new Date('2026-01-01') }`.

## A. Webhook Delivery & Data Sync
Send your data to another system. When this system is down, the task tries again.

```typescript
import { reactiveTask } from 'mongodash';

await reactiveTask({
    task: 'sync-order-to-erp',
    collection: 'orders',
    filter: { status: 'paid' },

    // List every field that must start a new sync. A change of another field is not sent.
    watchProjection: { status: 1, items: 1, shippingAddress: 1 },

    // Try again for 24 hours. The default gives up after about 2.5 minutes.
    retryPolicy: { type: 'exponential', min: '10s', max: '1h', maxDuration: '24h' },

    handler: async (context) => {
        const order = await context.getDocument();
        // PUT with the id, so a second run does not create a second order
        await axios.put(`https://erp.example.com/api/orders/${order._id}`, order, { timeout: 10000 });
    }
});
```

## B. Async Statistics Recalculation
Do slow calculations in the background, not in a request of your user. A deleted review does not start the task, because tasks run only for documents that exist.

```typescript
import { getCollection, reactiveTask } from 'mongodash';

await reactiveTask({
    task: 'recalc-product-rating',
    collection: 'reviews',
    watchProjection: { productId: 1, rating: 1 }, // Ignore changes of other fields
    debounce: '5s', // Run 5 seconds after the last change of the review

    handler: async (context) => {
        // The task belongs to one review, so read the product from it
        const { productId } = await context.getDocument();

        // Calculate new average
        const stats = await calculateAverageRating(productId);

        // Update product document
        await getCollection('products').updateOne(
            { _id: productId },
            { $set: { rating: stats.rating, reviewCount: stats.count } }
        );
    }
});
```

## C. Events
Store events in a collection, and let tasks react to them. When a task watches only the `_id`, later changes of the document do not run the handler again. After an error or a crash the handler can still run again, see [Delivery guarantees](./guides.md#delivery-guarantees).

```typescript
import { reactiveTask } from 'mongodash';

await reactiveTask({
    task: 'send-welcome-sequence',
    collection: 'app_events',

    // The _id never changes
    watchProjection: { _id: 1 },
    filter: { type: 'user-registered' },

    handler: async (context) => {
        const event = await context.getDocument();
        await emailService.sendWelcome(event.payload.email);
    }
});
```
