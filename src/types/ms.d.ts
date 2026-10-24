// ms@2 ships no type definitions. Only parsing is declared, the one use the
// token-lifetime parser makes of it. Stay on the major version jsonwebtoken
// depends on, so durations keep meaning what jsonwebtoken thinks they mean.
declare module 'ms' {
  function ms(value: string): number | undefined;
  namespace ms {}
  export = ms;
}
