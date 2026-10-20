import assert from "node:assert/strict";

export async function createVersion(app, input) {
  const payload = { ...input, operation: "create" };
  const preview = await app.inject({
    method: "POST",
    url: "/api/release-plans/preview",
    payload,
  });
  assert.equal(preview.statusCode, 200, preview.body);
  const response = await app.inject({
    method: "POST",
    url: "/api/versions",
    payload: { ...payload, token: preview.json().token },
  });
  assert.equal(response.statusCode, 201, response.body);
  return response.json();
}
