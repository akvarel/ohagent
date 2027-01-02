/** Threads §2.3: account values follow active definition values and precede instance values. */
export function userEnvironmentPatch(part, source, replace) {
  if (part !== "thread") return source;
  source = replace(source,
    "const value = this.runtime.instanceEnv(name);",
    "const value = this.runtime.userEnv(this.userId, name) ?? this.runtime.instanceEnv(name);");
  source = replace(source,
    "return Object.hasOwn(nested, name) ? nested[name] : this.runtime.instanceEnv(name);",
    "return Object.hasOwn(nested, name) ? nested[name] : this.runtime.userEnv(this.userId, name) ?? this.runtime.instanceEnv(name);");
  source = replace(source,
    "        return this.runtime.instanceEnv(name);\n    }\n    propagateEnv(",
    "        return this.runtime.userEnv(this.userId, name) ?? this.runtime.instanceEnv(name);\n    }\n    propagateEnv(");
  return source;
}
