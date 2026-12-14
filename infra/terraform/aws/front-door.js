// The gateway's front door (front-door.tf): CloudFront Function on viewer requests. Always overwrites, or
// removes, whatever the browser sent under these names, so a browser can't choose them.
function handler(event) {
  var request = event.request;
  var headers = request.headers;
  headers['x-forwarded-host'] = { value: headers.host.value };
  if (headers.authorization) headers['x-kuriko-authorization'] = { value: headers.authorization.value };
  else delete headers['x-kuriko-authorization'];
  delete headers.authorization;
  return request;
}
