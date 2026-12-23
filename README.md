# Honeypot Viewer

- A simple viewer based on Leaflet.js for custom honeypot 🍯

## Build

Requirements: Node.js/npm, LDC, a C linker, LLVM LTO tools, and `strip`.

```sh
npm ci
npm run build
```

`./build.sh` supports `all`, `web`, `cgi`, `package`, `doctor`, and `clean`. The CGI build is stripped with `strip --strip-all`; use `LTO=0` if full LTO is unsupported. On Debian/Ubuntu or Alpine, `./build.sh cgi --install-deps` installs backend build dependencies (root required).

To create a deployment archive, run `npm run package`. Set `BUILD_OUTPUT_DIR` to change its output directory.

## Install

You may need to rerun `setcap` for the binaries in `cgi-bin` on production machine.

```sh
sudo setcap cap_sys_ptrace,cap_dac_read_search=ep /path/to/cgi-bin/status
getcap /path/to/cgi-bin/status
```

Example configuration file for Nginx.

```nginx
server {
  listen 80;
  listen [::]:80;
  listen 8443 ssl;
  listen [::]:8443 ssl;
  ssl_certificate /etc/nginx/cert.pem;
  ssl_certificate_key /etc/nginx/cert.key;
  ssl_protocols TLSv1.2 TLSv1.3;
  root /path/to/dir/public;
  index index.html;
  server_name honeypot-viewer.sess.dn42;
  location / {
    try_files $uri $uri/ =404;
    error_page 404 /404.html;
    add_header Cache-Control "public, max-age=120, no-transform";
  }
  location = /cgi-bin/status {
    root /path/to/dir/;
    fastcgi_pass unix:/run/fcgiwrap.socket;
    include fastcgi_params;
    fastcgi_intercept_errors on;
    add_header Cache-Control "max-age=120, no-transform";
  }
}
```

## Contributing

Licensed under GNU GPL v3. PR welcome~

## See also

<https://sess.moe/posts/2026/honeypot-from-nft-to-osm/>
