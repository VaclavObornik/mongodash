# Collection and Client getters

Two functions that give you a collection and the client anywhere in your app.

## getCollection(name) => Collection

Returns a [collection](https://mongodb.github.io/node-mongodb-native/Next/classes/Collection.html). Uses the default database of the connection, which is the database in the connection string.

```typescript
import { getCollection } from 'mongodash'; 
const myCollection = getCollection('myCollectionName');
```

It is a shorter way to write `getMongoClient().db().collection('myCollectionName')`. Use the long form when you need the options of the driver.

## getMongoClient() => MongoClient

Returns the [`MongoClient`](https://mongodb.github.io/node-mongodb-native/Next/classes/MongoClient.html) that `init()` uses.

```typescript
import { getMongoClient } from 'mongodash'; 
const mongoClient = getMongoClient();
```
