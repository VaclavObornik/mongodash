# Collection and Client getters

Utility functions for global access to Collections and MongoClient.

## getCollection(name) => Collection

```typescript
getCollection(name) => Collection
```

Get a new instance of a [collection](https://mongodb.github.io/node-mongodb-native/Next/classes/Collection.html). Uses the default database of the connection, which is the database in the connection string.

```typescript
import { getCollection } from 'mongodash'; 
const myCollection = getCollection('myCollectionName');
```

The method just shortens `getMongoClient().db().collection('myCollectionName')`. Use the long form when you need the options of the driver.

## getMongoClient() => MongoClient

```typescript
getMongoClient() => MongoClient
```

Returns the global instance of MongoClient. See [official driver documentation](https://mongodb.github.io/node-mongodb-native/Next/classes/MongoClient.html) for documentation of MongoClient.

```typescript
import { getMongoClient } from 'mongodash'; 
const mongoClient = getMongoClient();
```
