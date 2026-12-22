# Examples & Use Cases

Reactive Tasks are versatile. Here are a few patterns you can implement:

## A. Webhook Delivery & Data Sync
Perfect for reliable delivery of data to external systems. If the external API is down, Mongodash will automatically retry with exponential backoff.

```typescript
await reactiveTask({
    task: 'sync-order-to-erp',
    collection: 'orders',
    filter: { status: 'paid' }, // Only sync when paid
    watchProjection: { status: 1 },  // Only check when status changes
    
    handler: async (context) => {
        const order = await context.getDocument();
        await axios.post('https://erp-system.com/api/orders', order);
    }
});
```

## B. Async Statistics Recalculation
Offload heavy calculations from the main request path. When a raw document changes, update the aggregated view in the background. A deleted review does not start the task, because tasks run only for documents that exist.

```typescript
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

## C. Pub-Sub (Event Bus)
Use Reactive Tasks as a distributed Event Bus. By creating an events collection and watching only the `_id`, you effectively create a listener that triggers **only once for each document**.

```typescript
await reactiveTask({
    task: 'send-welcome-sequence',
    collection: 'app_events',
    
    // TRICK: _id never changes. 
    // This config ensures that later changes of the document do not run the handler again.
    watchProjection: { _id: 1 }, 
    filter: { type: 'user-registered' },
    
    handler: async (context) => {
        const event = await context.getDocument();
        await emailService.sendWelcome(event.payload.email);
    }
});
```
