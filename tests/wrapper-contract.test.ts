// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import {
  analyzeWrapperContractFromSfc,
  invalidateWrapperContractForFile,
  resetWrapperContractCaches,
  resolveWrapperContractForTag,
} from '../wrapper-contract'

function writeComponent(root: string, name: string, source: string): string {
  const filePath = path.join(root, 'src', 'components', `${name}.vue`)
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, source)
  return filePath
}

/**
 * Run the wrapper-contract analyzer on an SFC source with the standard
 * component path and passthrough nested-contract resolution.
 */
function analyzeContract(component: string, source: string) {
  return analyzeWrapperContractFromSfc({
    filePath: `/src/components/${component}.vue`,
    source,
    testIdAttribute: 'data-testid',
    resolveNestedContract: () => null,
  })
}

describe('wrapper contract analysis', () => {
  it('uses the explicit ARIA role on the element receiving fallthrough attributes', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-pom-wrapper-tab-'))
    const filePath = writeComponent(root, 'TabItem', `
      <template>
        <li role="presentation">
          <button v-bind="$attrs" role="tab"><slot /></button>
        </li>
      </template>
      <script setup lang="ts">
      defineOptions({ inheritAttrs: false })
      </script>
    `)

    const contract = resolveWrapperContractForTag({
      tag: 'TabItem',
      vueFilesPathMap: new Map([['TabItem', filePath]]),
      wrapperSearchRoots: [],
      testIdAttribute: 'data-testid',
    })

    expect(contract?.role).toBe('tab')
    expect(contract?.forwardedTestIdTargetOffsets.size).toBe(1)
  })

  it('uses input interaction behavior for an editable combobox target', () => {
    const contract = analyzeContract('SearchBox',
      `
        <template>
          <div class="search-box">
            <input v-bind="$attrs" type="search" role="combobox" />
          </div>
        </template>
        <script setup>
        defineOptions({ inheritAttrs: false })
        </script>
      `,
    )

    expect(contract.role).toBe('input')
    expect(contract.targetRoles).toEqual(['input'])
  })

  it('does not classify an unrelated interactive descendant as the fallthrough target', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-pom-wrapper-panel-'))
    const filePath = writeComponent(root, 'Panel', `
      <template>
        <div class="panel"><button type="button">Dismiss</button></div>
      </template>
    `)

    const contract = resolveWrapperContractForTag({
      tag: 'Panel',
      vueFilesPathMap: new Map([['Panel', filePath]]),
      wrapperSearchRoots: [],
      testIdAttribute: 'data-testid',
    })

    expect(contract?.role).toBeNull()
    expect(contract?.forwardedTestIdTargetOffsets.size).toBe(1)
  })

  it('recognizes a useAttrs alias forwarded to a native control', () => {
    const source = `
      <template><button v-bind="attrs"><slot /></button></template>
      <script setup lang="ts">
      import { useAttrs as getAttrs } from 'vue'
      defineOptions({ inheritAttrs: false })
      const attrs = getAttrs()
      </script>
    `
    const contract = analyzeWrapperContractFromSfc({
      filePath: '/src/components/AppButton.vue',
      source,
      testIdAttribute: 'data-testid',
      resolveNestedContract: () => null,
    })

    expect(contract.role).toBe('button')
    expect(contract.forwardedTestIdTargetOffsets.size).toBe(1)
    expect([...contract.attrsObjectNames]).toContain('attrs')
  })

  it('recognizes a top-level rest binding from useAttrs', () => {
    const contract = analyzeContract('AppButton',
      `
        <template><button v-bind="buttonAttrs"><slot /></button></template>
        <script setup>
        import { useAttrs } from 'vue'
        defineOptions({ inheritAttrs: false })
        const { class: rootClass, style: rootStyle, ...buttonAttrs } = useAttrs()
        </script>
      `,
    )

    expect(contract.role).toBe('button')
    expect(contract.forwardedTestIdTargetOffsets.size).toBe(1)
  })

  it('recognizes a helper that forwards every attribute except named layout attributes', () => {
    const contract = analyzeContract('AppCheckbox',
      `
        <template>
          <div>
            <input v-bind="inputAttrs()" type="checkbox" />
          </div>
        </template>
        <script setup lang="ts">
        import { useAttrs } from 'vue'
        defineOptions({ inheritAttrs: false })
        const attrs = useAttrs()
        function inputAttrs(): Record<string, unknown> {
          const rest: Record<string, unknown> = {}
          for (const key in attrs) {
            if (key !== 'class' && key !== 'style') rest[key] = attrs[key]
          }
          return rest
        }
        </script>
      `,
    )

    expect(contract.role).toBe('checkbox')
    expect(contract.forwardedTestIdTargetOffsets.size).toBe(1)
  })

  it('does not treat a helper as forwarding the configured test-id when it filters that key', () => {
    const contract = analyzeWrapperContractFromSfc({
      filePath: '/src/components/AppCheckbox.vue',
      source: `
        <template><input v-bind="inputAttrs()" type="checkbox" /></template>
        <script setup>
        import { useAttrs } from 'vue'
        defineOptions({ inheritAttrs: false })
        const attrs = useAttrs()
        function inputAttrs() {
          const rest = {}
          for (const key in attrs) {
            if (key !== 'data-qa') rest[key] = attrs[key]
          }
          return rest
        }
        </script>
      `,
      testIdAttribute: 'data-qa',
      resolveNestedContract: () => null,
    })

    expect(contract.role).toBeNull()
    expect(contract.forwardedTestIdTargetOffsets.size).toBe(0)
  })

  it('does not infer forwarding when a later object property replaces the configured test-id', () => {
    const contract = analyzeWrapperContractFromSfc({
      filePath: '/src/components/AppButton.vue',
      source: `
        <template><button v-bind="buttonAttrs"><slot /></button></template>
        <script setup>
        import { useAttrs } from 'vue'
        defineOptions({ inheritAttrs: false })
        const attrs = useAttrs()
        const buttonAttrs = { ...attrs, 'data-qa': undefined }
        </script>
      `,
      testIdAttribute: 'data-qa',
      resolveNestedContract: () => null,
    })

    expect(contract.role).toBeNull()
    expect(contract.forwardedTestIdTargetOffsets.size).toBe(0)
  })

  it('recognizes an explicit configured test-id forwarding binding', () => {
    const contract = analyzeWrapperContractFromSfc({
      filePath: '/src/components/AppLink.vue',
      source: `
        <template>
          <a href="/docs" :data-qa="$attrs['data-qa']">Docs</a>
          <span>Help</span>
        </template>
        <script setup>
        defineOptions({ inheritAttrs: false })
        </script>
      `,
      testIdAttribute: 'data-qa',
      resolveNestedContract: () => null,
    })

    expect(contract.role).toBe('link')
    expect(contract.forwardedTestIdTargetOffsets.size).toBe(1)
  })

  it('keeps polymorphic forwarding targets discoverable without inventing one role', () => {
    const contract = analyzeContract('AppAction',
      `
        <template>
          <a v-if="href" v-bind="$attrs" :href="href"><slot /></a>
          <button v-else v-bind="$attrs"><slot /></button>
        </template>
        <script setup>
        defineOptions({ inheritAttrs: false })
        </script>
      `,
    )

    expect(contract.role).toBeNull()
    expect(contract.forwardedTestIdTargetOffsets.size).toBe(2)
    expect(contract.targetRoles).toEqual(['link', 'button'])
  })
})

describe('wrapper contract caching', () => {
  const wrapperSource = `
    <template>
      <button v-bind="$attrs"><slot /></button>
    </template>
    <script setup>
    defineOptions({ inheritAttrs: false })
    </script>
  `

  /** Count reads of wrapper sources without relying on module mocking. */
  function countWrapperReads(run: () => void): number {
    const readSpy = vi.spyOn(fs, 'readFileSync')
    try {
      run()
      return readSpy.mock.calls
        .filter(([file]) => typeof file === 'string' && file.endsWith('.vue'))
        .length
    }
    finally {
      readSpy.mockRestore()
    }
  }

  it('re-reads an unchanged wrapper only once across resolutions', () => {
    resetWrapperContractCaches()
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-pom-wrapper-cache-'))
    const filePath = writeComponent(root, 'ImmyButton', wrapperSource)
    const options = () => ({
      tag: 'ImmyButton',
      vueFilesPathMap: new Map([['ImmyButton', filePath]]),
      wrapperSearchRoots: [path.join(root, 'src', 'components')],
      testIdAttribute: 'data-testid',
    })

    let firstRole: string | null = null
    let secondRole: string | null = null
    const reads = countWrapperReads(() => {
      firstRole = resolveWrapperContractForTag(options())?.role ?? null
      secondRole = resolveWrapperContractForTag(options())?.role ?? null
    })

    expect(firstRole).toBe('button')
    expect(secondRole).toBe('button')
    expect(reads).toBe(1)
  })

  it('re-analyzes a wrapper whose source changed', () => {
    resetWrapperContractCaches()
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-pom-wrapper-cache-'))
    const filePath = writeComponent(root, 'ImmyButton', wrapperSource)
    const options = () => ({
      tag: 'ImmyButton',
      vueFilesPathMap: new Map([['ImmyButton', filePath]]),
      wrapperSearchRoots: [path.join(root, 'src', 'components')],
      testIdAttribute: 'data-testid',
    })

    expect(resolveWrapperContractForTag(options())?.role).toBe('button')

    fs.writeFileSync(filePath, `
      <template>
        <a v-bind="$attrs" href="/somewhere"><slot /></a>
      </template>
      <script setup>
      defineOptions({ inheritAttrs: false })
      </script>
    `)

    expect(resolveWrapperContractForTag(options())?.role).toBe('link')
  })

  it('drops a parent contract when a nested wrapper changes', () => {
    resetWrapperContractCaches()
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-pom-wrapper-cache-'))
    const childPath = writeComponent(root, 'ChildControl', `
      <template>
        <a v-bind="$attrs" href="/somewhere"><slot /></a>
      </template>
      <script setup>
      defineOptions({ inheritAttrs: false })
      </script>
    `)
    const parentPath = writeComponent(root, 'ParentAction', `
      <template>
        <ChildControl v-bind="$attrs"><slot /></ChildControl>
      </template>
      <script setup>
      defineOptions({ inheritAttrs: false })
      </script>
    `)
    const options = () => ({
      tag: 'ParentAction',
      vueFilesPathMap: new Map([['ParentAction', parentPath], ['ChildControl', childPath]]),
      wrapperSearchRoots: [path.join(root, 'src', 'components')],
      testIdAttribute: 'data-testid',
    })

    expect(resolveWrapperContractForTag(options())?.role).toBe('link')

    fs.writeFileSync(childPath, `
      <template>
        <button v-bind="$attrs"><slot /></button>
      </template>
      <script setup>
      defineOptions({ inheritAttrs: false })
      </script>
    `)
    invalidateWrapperContractForFile(childPath)

    expect(resolveWrapperContractForTag(options())?.role).toBe('button')
  })

  it('remembers nested wrappers reached through a cached contract', () => {
    resetWrapperContractCaches()
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-pom-wrapper-cache-'))
    const linkRoot = `
      <template>
        <a v-bind="$attrs" href="/somewhere"><slot /></a>
      </template>
      <script setup>
      defineOptions({ inheritAttrs: false })
      </script>
    `
    const grandchildPath = writeComponent(root, 'GrandControl', linkRoot)
    const childPath = writeComponent(root, 'ChildControl', `
      <template>
        <GrandControl v-bind="$attrs"><slot /></GrandControl>
      </template>
      <script setup>
      defineOptions({ inheritAttrs: false })
      </script>
    `)
    const firstParentPath = writeComponent(root, 'FirstAction', `
      <template>
        <ChildControl v-bind="$attrs"><slot /></ChildControl>
      </template>
      <script setup>
      defineOptions({ inheritAttrs: false })
      </script>
    `)
    const secondParentPath = writeComponent(root, 'SecondAction', `
      <template>
        <ChildControl v-bind="$attrs"><slot /></ChildControl>
      </template>
      <script setup>
      defineOptions({ inheritAttrs: false })
      </script>
    `)
    const vueFilesPathMap = new Map([
      ['GrandControl', grandchildPath],
      ['ChildControl', childPath],
      ['FirstAction', firstParentPath],
      ['SecondAction', secondParentPath],
    ])
    const options = (tag: string) => ({
      tag,
      vueFilesPathMap,
      wrapperSearchRoots: [path.join(root, 'src', 'components')],
      testIdAttribute: 'data-testid',
    })

    // Resolving the first parent caches it, the child and the grandchild.
    expect(resolveWrapperContractForTag(options('FirstAction'))?.role).toBe('link')

    // The second parent is analyzed fresh but finds the child in the cache, so the
    // grandchild is only recorded if the cached entry's nested paths are merged in.
    expect(resolveWrapperContractForTag(options('SecondAction'))?.role).toBe('link')

    fs.writeFileSync(grandchildPath, `
      <template>
        <button v-bind="$attrs"><slot /></button>
      </template>
      <script setup>
      defineOptions({ inheritAttrs: false })
      </script>
    `)
    invalidateWrapperContractForFile(grandchildPath)

    expect(resolveWrapperContractForTag(options('SecondAction'))?.role).toBe('button')
  })

  it('drops cached contracts on reset and on invalidating one file', () => {
    resetWrapperContractCaches()
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-pom-wrapper-cache-'))
    const filePath = writeComponent(root, 'ImmyButton', wrapperSource)
    const options = () => ({
      tag: 'ImmyButton',
      vueFilesPathMap: new Map([['ImmyButton', filePath]]),
      wrapperSearchRoots: [path.join(root, 'src', 'components')],
      testIdAttribute: 'data-testid',
    })

    const reads = countWrapperReads(() => {
      resolveWrapperContractForTag(options())
      invalidateWrapperContractForFile(filePath)
      resolveWrapperContractForTag(options())
      resetWrapperContractCaches()
      resolveWrapperContractForTag(options())
    })

    expect(reads).toBe(3)
  })
})
