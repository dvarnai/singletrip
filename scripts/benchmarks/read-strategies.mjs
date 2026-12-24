import { createPgSession } from "singletrip/pg";

export const readCount = 3;

async function parallelReads(client, queries) {
  const results = await Promise.all(queries.map((query) => client.query(query)));
  return results.map((result) => result.rows);
}

export const strategies = [
  {
    name: "sequential pg",
    dispatches: readCount,
    async read(client, queries) {
      const rows = [];
      for (const query of queries) {
        rows.push((await client.query(query)).rows);
      }
      return rows;
    },
  },
  { name: "parallel pg", dispatches: readCount, read: parallelReads },
  {
    name: "singletrip",
    dispatches: 1,
    read: (client, queries) => parallelReads(createPgSession({ client }).db, queries),
  },
  {
    name: "manual pg",
    dispatches: 1,
    async read(client, queries) {
      // These ranges are adjacent and the fixture has no gaps. A hand-written
      // query can fetch them all at once and split the ordered result locally.
      const last = queries.at(-1).values[1];
      const { rows } = await client.query({ text: queries[0].text, values: [1, last] });
      return queries.map(({ values: [start, end] }) => rows.slice(start - 1, end));
    },
  },
];
