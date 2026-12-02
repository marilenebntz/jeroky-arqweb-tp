# Primer Final ArqWeb 2026 - Variante A (reconstrucción del índice).
.PHONY: examen-test examen-e2e examen-limpiar

UNIT_TESTS = \
	cna/services/event-bridge/test/eventstore.test.js \
	cna/services/search-svc/test/examen.test.js \
	examen/contratos/test/contrato.test.js

# Pruebas unitarias y de contrato. Sin red externa ni dependencias npm.
examen-test:
	@mkdir -p resultados
	node --test --test-concurrency=1 \
		--test-reporter=spec --test-reporter-destination=stdout \
		--test-reporter=junit --test-reporter-destination=resultados/unit.xml \
		$(UNIT_TESTS)

# Entorno docker compose + monolito simulado + pruebas T1-T4 y R5.
examen-e2e:
	bash examen/verificar.sh

examen-limpiar:
	docker compose -f examen/e2e/compose.e2e.yml down -v --remove-orphans
	rm -rf resultados
