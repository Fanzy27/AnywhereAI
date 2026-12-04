/** Source management has one real implementation, also used from Settings. */
import Page from '../sources'
export function Sources() {
  return (
    <Page
      go={(page, param) => {
        window.location.hash =
          '#/' + page + (param ? '/' + encodeURIComponent(param).replace(/%2F/g, '/') : '')
      }}
    />
  )
}
