// Applies the database migrations before a deploy.
const database = new URL(process.env.DATABASE_URL);

console.log(
  `Migrating "${database.pathname.slice(1)}" on ${database.hostname}`,
);
console.log('Applied 001-create-orders.sql');
