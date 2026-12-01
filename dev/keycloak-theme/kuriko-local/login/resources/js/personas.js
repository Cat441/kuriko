// The local Keycloak only (npm run try): one click signs in as one of the made-up people in
// dev/keycloak/kuriko-realm.json. It fills in Keycloak's own form and sends it, so signing in is
// exactly what it is with a real identity provider. Keep this list in step with the realm and the
// dev policy (dev/seed.sql), and with the table in docs/development.md.
(function () {
  var PEOPLE = [
    { user: "dan", name: "Dan", role: "Sales · builds tools", sees: "Deals, with customers' emails masked. Changes only his own CRM contacts." },
    { user: "maya", name: "Maya", role: "Sales, marketing and ops · builds tools", sees: "Deals, campaigns and GitHub. Changes any CRM contact." },
    { user: "tariq", name: "Tariq", role: "Admin · every team", sees: "Everything, unmasked, and the Admin pages." },
    { user: "sam", name: "Sam", role: "Sales rep · opens tools", sees: "Sales data, but doesn't build: opens what others share." },
    { user: "priya", name: "Priya", role: "Support · opens tools", sees: "Tickets and CRM contacts. No deals, so a deals tool is closed to her." },
    { user: "lena", name: "Lena", role: "Finance · opens tools", sees: "Invoices, and deals with emails shown. CRM companies only." },
  ];

  function el(tag, className, text) {
    var e = document.createElement(tag);
    if (className) e.className = className;
    if (text) e.textContent = text;
    return e;
  }

  document.addEventListener("DOMContentLoaded", function () {
    var form = document.getElementById("kc-form-login");
    var username = form && form.querySelector("#username");
    var password = form && form.querySelector("#password");
    if (!form || !username || !password) return;

    var box = el("section", "kuriko-personas");
    box.setAttribute("aria-labelledby", "kuriko-personas-title");
    var title = el("h2", null, "Sign in as someone");
    title.id = "kuriko-personas-title";
    box.appendChild(title);
    box.appendChild(el("p", "kuriko-personas-note", "Made-up people at a made-up company. Each sees different data. Everyone's password is “password”."));

    var list = el("ul");
    PEOPLE.forEach(function (p) {
      var item = el("li");
      var button = el("button");
      button.type = "button";
      button.appendChild(el("span", "kuriko-persona-name", p.name));
      button.appendChild(el("span", "kuriko-persona-role", p.role));
      button.appendChild(el("span", "kuriko-persona-sees", p.sees));
      button.addEventListener("click", function () {
        username.value = p.user;
        password.value = "password";
        if (form.requestSubmit) form.requestSubmit();
        else form.submit();
      });
      item.appendChild(button);
      list.appendChild(item);
    });
    box.appendChild(list);
    box.appendChild(el("p", "kuriko-personas-or", "or sign in with a username"));
    form.parentNode.insertBefore(box, form);
  });
})();
